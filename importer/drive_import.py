#!/usr/bin/env python3
"""Load Google Form response files from a Google Drive folder into the OAF database.

Each file in the folder holds the responses for ONE event. The event comes from the
file name, which must contain the event date, for example:

    2026-12-12 Christmas party.csv
    12.12.2026 Christmas party (Responses)      <- a Google Sheet

Supported files: CSV, Excel (.xlsx) and Google Sheets (first tab).

A file is processed once per version. Edit or replace it and it is loaded again:
families are matched by email, so nobody is counted twice, and a family's newest
answer replaces its older one. Families who registered on the OAF web form are never
overwritten.

Environment variables:
  DATABASE_URL                 PostgreSQL connection string (Supabase "Session pooler")
  DRIVE_FOLDER_ID              ID of the Google Drive folder to watch
  GOOGLE_SERVICE_ACCOUNT_JSON  The service account key (the whole JSON text)

For testing, or with Google Drive for desktop, read a local folder instead:
  python drive_import.py --local-folder "/path/to/folder"

The log never prints personal data, because GitHub shows the log of a public repository
to anyone.
"""

import argparse
import csv
import datetime as dt
import hashlib
import io
import json
import os
import re
import sys
import unicodedata
from zoneinfo import ZoneInfo

import openpyxl
import psycopg

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_PEOPLE = 20
# Google Forms writes timestamps in the form owner's time zone.
FORM_TIMEZONE = ZoneInfo(os.environ.get("FORM_TIMEZONE") or "Europe/Helsinki")
SHEET = "application/vnd.google-apps.spreadsheet"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
CSV_TYPES = {"text/csv", "text/plain", "application/csv", "text/comma-separated-values"}

# ---------------------------------------------------------------------------
# Which form question goes where. Headers are matched in lower case.
# If your form words a question differently, add a pattern here.
# ---------------------------------------------------------------------------
KID = r"(kid|child|children|lapsi|lapset|lasten|lapsia)"
COLUMN_PATTERNS = {
    "timestamp": r"^(timestamp|aikaleima)$",
    "email":     r"e-?mail|sähköposti",
    "kid_ages":  rf"({KID}.*(\bages?\b|\bikä|\biät))|((\bages?\b|\bikä|\biät).*{KID})",
    "kids":      KID,                      # may match several columns, e.g. "above 12" and "below 12"
    "adults":    r"adult|aikuis",
    "phone":     r"phone|mobile|puhelin|whatsapp|contact number",
    "payment":   r"payment|maksutapa|maksu",
    "amount":    r"amount|€|\beur\b|summa",
    "comments":  r"comment|remark|note|message|lisätiedot|kommentti|viesti",
    "name":      r"name|nimi",
}
# A children's column such as "Number of kids above 12 years" puts them in the 13-17 group.
TEEN_COLUMN = re.compile(r"(above|over|older than|yli)\s*(1[2-6])")
WORD_NUMBERS = {"zero": 0, "none": 0, "no": 0, "one": 1, "two": 2, "three": 3, "four": 4,
                "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
                "nolla": 0, "yksi": 1, "kaksi": 2, "kolme": 3, "neljä": 4, "viisi": 5}
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class FileProblem(Exception):
    """The file can't be imported as it is. The message tells the organiser what to fix."""


# ---------------------------------------------------------------------------
# Reading files
# ---------------------------------------------------------------------------

def rows_from_csv(data: bytes):
    for enc in ("utf-8-sig", "cp1252"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    sample = text[:8192]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    return [row for row in csv.reader(io.StringIO(text), dialect)]


def rows_from_xlsx(data: bytes):
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    ws = wb.worksheets[0]
    return [["" if v is None else v for v in row] for row in ws.iter_rows(values_only=True)]


def table_from_file(kind: str, data: bytes):
    if len(data) > MAX_FILE_BYTES:
        raise FileProblem("The file is larger than 10 MB.")
    if kind == "xlsx":
        try:
            rows = rows_from_xlsx(data)
        except Exception:
            raise FileProblem("The Excel file couldn't be opened. Save it again as .xlsx or CSV.")
    else:
        rows = rows_from_csv(data)
    rows = [r for r in rows if any(str(c).strip() for c in r)]
    if len(rows) < 2:
        raise FileProblem("The file has no responses in it.")
    header = [str(h).strip() for h in rows[0]]
    return header, rows[1:]


# ---------------------------------------------------------------------------
# Understanding the columns
# ---------------------------------------------------------------------------

def detect_columns(header):
    lower = [unicodedata.normalize("NFC", h).lower() for h in header]
    taken = set()
    cols = {}

    def find(field, many=False):
        hits = [i for i, h in enumerate(lower) if i not in taken and h and re.search(COLUMN_PATTERNS[field], h)]
        if field == "kids":
            hits = [i for i in hits if not re.search(COLUMN_PATTERNS["name"], lower[i])]
        if field == "name":
            hits = [i for i in hits if not re.search(COLUMN_PATTERNS["email"], lower[i]) and not re.search(KID, lower[i])]
        if not hits:
            return
        chosen = hits if many else hits[:1]
        taken.update(chosen)
        cols[field] = chosen if many else chosen[0]

    for field in ("timestamp", "email", "kid_ages"):
        find(field)
    find("kids", many=True)
    for field in ("adults", "phone", "payment", "amount", "comments", "name"):
        find(field)

    if "email" not in cols:
        raise FileProblem("No email column found. Turn on \"Collect email addresses\" in the form, "
                          "or name a question \"Email\".")
    if "adults" not in cols and "kids" not in cols and "kid_ages" not in cols:
        raise FileProblem("No column for the number of adults or children found. Name the questions "
                          "\"Number of adults\" and \"Number of kids\", or add your wording to "
                          "COLUMN_PATTERNS in drive_import.py.")
    teen = {i: bool(TEEN_COLUMN.search(lower[i])) for i in cols.get("kids", [])}
    return cols, teen


def cell(row, i):
    if i is None or i >= len(row):
        return ""
    v = row[i]
    return v if isinstance(v, (dt.datetime, dt.date, int, float)) else str(v).strip()


def to_count(v):
    if isinstance(v, (int, float)):
        n = int(v)
    else:
        s = str(v).strip().lower()
        if not s:
            return 0
        m = re.search(r"\d+", s)
        if m:
            n = int(m.group())
        else:
            n = next((num for word, num in WORD_NUMBERS.items() if re.search(rf"\b{word}\b", s)), None)
            if n is None:
                raise ValueError(s)
    if not 0 <= n <= MAX_PEOPLE:
        raise ValueError(n)
    return n


def to_ages(v):
    """'5, 8' -> [5, 8]; '6 months and 3 years' -> [0, 3]."""
    if isinstance(v, (int, float)):
        return [int(v)] if 0 <= v <= 17 else []
    ages = []
    for num, unit in re.findall(r"(\d{1,2})(?:[.,]\d+)?\s*(months?|mos?|kk|kuukau\w*)?", str(v).lower()):
        n = 0 if unit else int(num)
        if n <= 17:
            ages.append(n)
    return ages


def to_amount(v):
    if isinstance(v, (int, float)):
        return round(float(v), 2)
    s = re.sub(r"[^\d,.\-]", "", str(v))
    if not s:
        return None
    if "," in s and "." not in s:
        s = s.replace(",", ".")
    s = s.replace(",", "")
    try:
        return round(float(s), 2)
    except ValueError:
        return None


TIME_FORMATS = ["%m/%d/%Y %H:%M:%S", "%d/%m/%Y %H:%M:%S", "%d.%m.%Y %H.%M.%S", "%d.%m.%Y %H:%M:%S",
                "%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%m/%d/%Y %H:%M", "%d.%m.%Y klo %H.%M.%S"]


def to_time(v, day_first):
    if isinstance(v, dt.datetime):
        return v if v.tzinfo else v.replace(tzinfo=FORM_TIMEZONE)
    s = str(v).strip()
    if not s:
        return None
    formats = TIME_FORMATS if not day_first else [f for f in TIME_FORMATS if not f.startswith("%m")] + TIME_FORMATS
    for f in formats:
        try:
            return dt.datetime.strptime(s, f).replace(tzinfo=FORM_TIMEZONE)
        except ValueError:
            continue
    return None


def is_day_first(values):
    for v in values:
        m = re.match(r"^(\d{1,2})/(\d{1,2})/\d{4}", str(v))
        if m and int(m.group(1)) > 12:
            return True
    return False


# ---------------------------------------------------------------------------
# Turning rows into families
# ---------------------------------------------------------------------------

def families_from_table(header, rows):
    cols, teen = detect_columns(header)
    day_first = is_day_first([cell(r, cols.get("timestamp")) for r in rows])
    families = {}
    problems = {}

    def skip(reason, line):
        problems.setdefault(reason, []).append(line)

    for n, row in enumerate(rows, start=2):  # spreadsheet line numbers; line 1 is the header
        email = str(cell(row, cols["email"])).strip().lower()
        if not EMAIL_RE.match(email) or len(email) > 254:
            skip("no valid email", n)
            continue
        try:
            adults = to_count(cell(row, cols.get("adults")))
            kid_counts = [(to_count(cell(row, i)), teen[i]) for i in cols.get("kids", [])]
        except ValueError:
            skip("a number that couldn't be read", n)
            continue
        ages = to_ages(cell(row, cols.get("kid_ages"))) if "kid_ages" in cols else []

        name = str(cell(row, cols.get("name")))[:120] or None
        people = []
        for i in range(adults):
            people.append({"full_name": name if i == 0 else None, "age": None, "age_band": "Adult, age unknown"})
        if ages:
            people += [{"full_name": None, "age": a, "age_band": None} for a in ages]
            extra = sum(c for c, _ in kid_counts) - len(ages)
            people += [{"full_name": None, "age": None, "age_band": "Child, age unknown"}] * max(extra, 0)
        else:
            for count, is_teen in kid_counts:
                band = "13-17" if is_teen else "Child, age unknown"
                people += [{"full_name": None, "age": None, "age_band": band}] * count

        if not people:
            skip("nobody attending", n)
            continue
        if len(people) > MAX_PEOPLE:
            skip(f"more than {MAX_PEOPLE} people", n)
            continue

        family = {
            "email": email,
            "contact_name": name,
            "phone": str(cell(row, cols.get("phone")))[:40] or None,
            "payment_mode": str(cell(row, cols.get("payment")))[:120] or None,
            "amount_paid": to_amount(cell(row, cols.get("amount"))) if "amount" in cols else None,
            "comments": str(cell(row, cols.get("comments")))[:2000] or None,
            "submitted_at": to_time(cell(row, cols.get("timestamp")), day_first) if "timestamp" in cols else None,
            "people": people,
        }
        # Google adds new answers at the bottom, so a later line is the newer answer.
        families[email] = family

    return families, len(rows), problems


def fingerprint(f):
    body = {k: v for k, v in f.items() if k != "submitted_at"}
    return hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()


# ---------------------------------------------------------------------------
# Working out the event from the file name
# ---------------------------------------------------------------------------

def event_from_name(name):
    stem = re.sub(r"\.(csv|xlsx)$", "", name, flags=re.I)
    m = re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", stem)
    if m:
        y, mo, d = map(int, m.groups())
    else:
        m = re.search(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", stem)
        if not m:
            raise FileProblem("The file name has no event date. Rename it to start with the date, "
                              "like \"2026-12-12 Christmas party\".")
        d, mo, y = map(int, m.groups())
    try:
        date = dt.date(y, mo, d)
    except ValueError:
        raise FileProblem("The date in the file name isn't a real date.")
    title = (stem[:m.start()] + " " + stem[m.end():])
    title = re.sub(r"\((responses|vastaukset)\)|^copy of|^kopio:?", "", title.strip(), flags=re.I)
    title = re.sub(r"\s+", " ", title).strip(" -_,.") or "OAF event"
    return date, title[:200]


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

def find_or_create_event(cur, date, title):
    cur.execute("select id, title from public.events where event_date = %s", (date,))
    same_day = cur.fetchall()
    if len(same_day) == 1:
        return same_day[0][0]
    for eid, t in same_day:
        if t.strip().lower() == title.lower():
            return eid
    cur.execute("insert into public.events (title, event_date, registration_open) values (%s, %s, false) returning id",
                (title, date))
    return cur.fetchone()[0]


def save_family(cur, event_id, f):
    """Returns 'added', 'updated', 'unchanged' or 'online'."""
    digest = fingerprint(f)
    cur.execute("select id, source, import_hash, submitted_at from public.registrations "
                "where event_id = %s and lower(email) = %s", (event_id, f["email"]))
    found = cur.fetchone()
    values = (f["contact_name"], f["phone"], f["payment_mode"], f["amount_paid"], f["comments"],
              f["submitted_at"], digest)
    if found is None:
        cur.execute("insert into public.registrations (event_id, email, source, contact_name, phone, payment_mode, "
                    "amount_paid, comments, submitted_at, import_hash, consent_at) "
                    "values (%s, %s, 'import', %s, %s, %s, %s, %s, %s, %s, coalesce(%s, now())) returning id",
                    (event_id, f["email"], *values, f["submitted_at"]))
        reg_id, result = cur.fetchone()[0], "added"
    else:
        reg_id, source, old_digest, old_time = found
        if source == "form":
            return "online"
        if old_digest == digest:
            return "unchanged"
        if old_time and f["submitted_at"] and f["submitted_at"] < old_time:
            return "unchanged"  # an older answer than the one already stored
        cur.execute("update public.registrations set contact_name = %s, phone = %s, payment_mode = %s, "
                    "amount_paid = %s, comments = %s, submitted_at = %s, import_hash = %s where id = %s",
                    (*values, reg_id))
        cur.execute("delete from public.attendees where registration_id = %s", (reg_id,))
        result = "updated"
    cur.executemany("insert into public.attendees (registration_id, full_name, gender, age, age_band, imported) "
                    "values (%s, %s, 'Not recorded', %s, %s, true)",
                    [(reg_id, p["full_name"], p["age"], p["age_band"]) for p in f["people"]])
    return result


def plural(n, one, many):
    return f"{n} {one if n == 1 else many}"


def describe(problems):
    parts = []
    for reason, lines in problems.items():
        shown = ", ".join(map(str, lines[:10])) + (" and more" if len(lines) > 10 else "")
        parts.append(f"{plural(len(lines), 'response', 'responses')} skipped with {reason} "
                     f"({'line' if len(lines) == 1 else 'lines'} {shown})")
    return "; ".join(parts)


def import_file(conn, file):
    """file: dict with id, name, modified, kind, fetch() -> bytes. Logs the outcome."""
    with conn.cursor() as cur:
        cur.execute("select 1 from public.import_log where drive_file_id = %s and file_modified_at = %s",
                    (file["id"], file["modified"]))
        if cur.fetchone():
            return None  # this version was already handled

    log = {"event_id": None, "status": "imported", "rows_read": 0, "families_added": 0,
           "families_updated": 0, "families_unchanged": 0, "rows_skipped": 0, "message": None}
    try:
        if file["kind"] is None:
            raise FileProblem("This type of file can't be read. Use CSV, Excel (.xlsx) or a Google Sheet.")
        date, title = event_from_name(file["name"])
        header, rows = table_from_file(file["kind"], file["fetch"]())
        families, log["rows_read"], problems = families_from_table(header, rows)
        with conn.transaction(), conn.cursor() as cur:
            event_id = find_or_create_event(cur, date, title)
            log["event_id"] = event_id
            online = 0
            for f in families.values():
                result = save_family(cur, event_id, f)
                if result == "online":
                    online += 1
                else:
                    log["families_" + result] += 1
        log["rows_skipped"] = sum(len(v) for v in problems.values())
        notes = []
        duplicates = log["rows_read"] - log["rows_skipped"] - len(families)
        if duplicates:
            notes.append(f"{plural(duplicates, 'earlier answer', 'earlier answers')} replaced by the same family's newer answer")
        if online:
            notes.append(f"{plural(online, 'family', 'families')} kept as registered on the OAF web form")
        if problems:
            notes.append(describe(problems))
        log["message"] = "; ".join(notes) or None
    except FileProblem as e:
        log.update(status="failed", message=str(e), event_id=None)

    with conn.transaction(), conn.cursor() as cur:
        cur.execute("insert into public.import_log (drive_file_id, file_name, file_modified_at, event_id, status, "
                    "rows_read, families_added, families_updated, families_unchanged, rows_skipped, message) "
                    "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
                    (file["id"], file["name"][:300], file["modified"], log["event_id"], log["status"],
                     log["rows_read"], log["families_added"], log["families_updated"],
                     log["families_unchanged"], log["rows_skipped"], log["message"]))
    return log


# ---------------------------------------------------------------------------
# Where the files come from
# ---------------------------------------------------------------------------

def kind_of(name, mime):
    if mime == SHEET:
        return "sheet"
    if mime == XLSX or name.lower().endswith(".xlsx"):
        return "xlsx"
    if mime in CSV_TYPES or name.lower().endswith(".csv"):
        return "csv"
    return None


def drive_files(folder_id, key_json, http=None):
    from googleapiclient.discovery import build
    from googleapiclient.http import MediaIoBaseDownload

    if http is not None:  # used by the tests
        drive = build("drive", "v3", http=http, cache_discovery=False, static_discovery=True)
    else:
        from google.oauth2 import service_account
        creds = service_account.Credentials.from_service_account_info(
            json.loads(key_json), scopes=["https://www.googleapis.com/auth/drive.readonly"])
        drive = build("drive", "v3", credentials=creds, cache_discovery=False, static_discovery=True)

    def fetcher(file_id, kind):
        def fetch():
            req = (drive.files().export_media(fileId=file_id, mimeType="text/csv") if kind == "sheet"
                   else drive.files().get_media(fileId=file_id, supportsAllDrives=True))
            buf = io.BytesIO()
            dl = MediaIoBaseDownload(buf, req)
            done = False
            while not done:
                _, done = dl.next_chunk()
                if buf.tell() > MAX_FILE_BYTES:
                    raise FileProblem("The file is larger than 10 MB.")
            return buf.getvalue()
        return fetch

    token = None
    while True:
        res = drive.files().list(
            q=f"'{folder_id}' in parents and trashed = false",
            fields="nextPageToken, files(id, name, mimeType, modifiedTime)",
            pageSize=200, pageToken=token, orderBy="modifiedTime",
            supportsAllDrives=True, includeItemsFromAllDrives=True).execute()
        for f in res.get("files", []):
            if f["mimeType"] in ("application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut"):
                continue
            kind = kind_of(f["name"], f["mimeType"])
            yield {"id": f["id"], "name": f["name"], "modified": f["modifiedTime"], "kind": kind,
                   "fetch": fetcher(f["id"], kind)}
        token = res.get("nextPageToken")
        if not token:
            break


def local_files(folder):
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        if not os.path.isfile(path) or name.startswith("."):
            continue
        st = os.stat(path)
        modified = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).isoformat()
        yield {"id": "local:" + os.path.abspath(path), "name": name, "modified": modified,
               "kind": kind_of(name, ""), "fetch": (lambda p=path: open(p, "rb").read())}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--local-folder", help="read files from this folder instead of Google Drive")
    args = ap.parse_args()

    db_url = os.environ.get("DATABASE_URL")
    if not db_url:
        sys.exit("DATABASE_URL is not set.")
    if args.local_folder:
        files = local_files(args.local_folder)
    else:
        folder, key = os.environ.get("DRIVE_FOLDER_ID"), os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON")
        if not folder or not key:
            sys.exit("DRIVE_FOLDER_ID and GOOGLE_SERVICE_ACCOUNT_JSON must be set.")
        files = drive_files(folder.strip(), key)

    seen = handled = failed = 0
    with psycopg.connect(db_url, autocommit=True, prepare_threshold=None) as conn:
        for f in files:
            seen += 1
            log = import_file(conn, f)
            if log is None:
                continue
            handled += 1
            if log["status"] == "failed":
                failed += 1
                print(f"NOT LOADED  {f['name']}: {log['message']}")
            else:
                print(f"LOADED      {f['name']}: {log['rows_read']} responses, {log['families_added']} new families, "
                      f"{log['families_updated']} updated, {log['families_unchanged']} unchanged"
                      + (f". {log['message']}" if log["message"] else ""))
    print(f"{seen} files in the folder, {handled} new or changed, {failed} could not be loaded.")
    if failed:
        sys.exit(1)  # makes GitHub email you about the problem


if __name__ == "__main__":
    main()
