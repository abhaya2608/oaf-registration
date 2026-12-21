# OAF event registration

A public registration form, a PostgreSQL database, and a private admin page with reports, charts, event-day check-in and CSV export. Google Form response files dropped into a Google Drive folder are loaded into the same database every hour. It uses open-source software throughout: Supabase (PostgreSQL), Python, Chart.js and plain HTML/JavaScript.

| File | Purpose |
|---|---|
| `index.html`, `form.js` | Registration form for families. No login needed. |
| `admin.html`, `admin.js` | Reports, check-in and event management. Login required. |
| `style.css` | Look of both pages |
| `config.js` | Your project address, key and organisation name |
| `schema.sql` | Creates the database and its access rules |
| `migration-002-drive-import.sql` | Adds what the Drive import needs. Run it after `schema.sql` |
| `importer/drive_import.py` | Reads the Drive folder and loads new or changed files |
| `.github/workflows/drive-import.yml` | Runs the importer every hour on GitHub |

## Setup (about 20 minutes)

### 1. Create the database

1. Create a free account at supabase.com and a new project. Choose an EU region.
2. Open **SQL Editor**, paste all of `schema.sql`, and select **Run**.
3. Do the same with `migration-002-drive-import.sql`. If your database already has `schema.sql` from before, run only this file. It keeps your existing data.

### 2. Create your admin login

1. Go to **Authentication > Users > Add user > Create new user**. Enter your email and a strong password, and auto-confirm the user.
2. In **SQL Editor**, run this with your email:

   ```sql
   insert into public.admins (user_id)
   select id from auth.users where email = 'you@example.com';
   ```

3. Go to **Authentication > Sign In / Providers** and turn off **Allow new users to sign up**.

Repeat steps 1 and 2 for each extra organiser. To add one later, you only need those two steps.

### 3. Connect the pages

In Supabase, open **Project Settings > API Keys** and copy the **publishable** key (it starts with `sb_publishable_`). Put it in `config.js` with your project URL, organisation name and contact email.

The publishable key is meant to be public. Never put a **secret** key in `config.js`.

### 4. Publish the pages

1. Create a public GitHub repository and upload all of these files, including the `.github` folder.
2. In the repository, go to **Settings > Pages**, and deploy from the `main` branch.
3. Your form is at `https://YOUR-NAME.github.io/REPO/` and the admin page at `.../admin.html`.

If you had `.github/workflows/keepalive.yml` from an earlier version, delete it. The hourly import job below also keeps the database awake.

### 5. Set up the Google Drive folder

This lets you drop a Google Form export into a Drive folder and have it loaded within the hour.

**a. Create a Google robot account (service account).** It reads the folder on your behalf and can't change anything in it.

1. Go to console.cloud.google.com and create a project, for example "OAF import".
2. Open **APIs & Services > Library**, search for **Google Drive API**, and select **Enable**.
3. Open **IAM & Admin > Service Accounts > Create service account**. Name it "oaf-import", and skip the optional steps.
4. Open the new account, go to **Keys > Add key > Create new key > JSON**. A key file downloads. Keep it private; anyone with it can read the folder.

**b. Create the folder.** In Google Drive, create a folder such as "OAF form responses". Select **Share**, paste the service account's email address (it ends in `iam.gserviceaccount.com`), and give it **Viewer** access. Open the folder and copy its ID from the address bar: the part after `/folders/`.

**c. Get the database address.** In Supabase, select **Connect** at the top of the project, and copy the **Session pooler** connection string. Replace `[YOUR-PASSWORD]` with your database password. If you've forgotten it, reset it in **Project Settings > Database**. GitHub can only reach this pooler address, not the "Direct connection" one.

**d. Give GitHub the three values.** In your repository, open **Settings > Secrets and variables > Actions** and add three repository secrets:

| Name | Value |
|---|---|
| `DATABASE_URL` | The Session pooler connection string |
| `DRIVE_FOLDER_ID` | The folder ID |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The whole contents of the key file. Open it in a text editor and paste everything. |

**e. Test it.** Open the **Actions** tab, select **Load Google Form files from Drive > Run workflow**, and check the result. After that it runs every hour by itself.

GitHub can switch off scheduled jobs in a repository with no activity for 60 days, and it emails you first. Re-enable the job when that happens. If the database pauses anyway, select **Resume project** in Supabase; your data is kept.

## Loading Google Form responses

1. In Google Forms, open **Responses**, then choose **Download responses (.csv)** from the ⋮ menu. Excel files and Google Sheets work too.
2. **Name the file after the event, starting with its date:** `2026-12-12 Christmas party.csv` or `12.12.2026 Christmas party.csv`. The importer creates the event if it doesn't exist yet. If an event already exists on that date, the responses go into it.
3. Drop the file into the Drive folder. Within an hour it shows under **admin.html > Events > Google Drive imports**, with the number of families added and any responses it skipped, plus the reason.

**Updating.** Drop a newer download of the same form, or edit the file, and it's loaded again. Families are matched by email, and a family's newest answer replaces the older one, so nobody is counted twice. Families who registered through the OAF web form are never overwritten. Tip: you can move the form's linked response Google Sheet itself into the folder, as long as its name starts with the date. New responses are then picked up every hour without downloading anything.

**What the importer reads.** It recognises common question wordings in English and Finnish:

| Needed | Example question |
|---|---|
| Email (required) | Email Address *(turn on "Collect email addresses")* |
| Adults | Number of adults |
| Children | Number of kids. Several columns, such as "kids above 12" and "kids below 12", are added together |
| Children's ages *(optional)* | Age of kids, such as "5, 8" or "6 months" |
| Also kept | Timestamp, Name, Phone, Mode of payment, Amount paid, Comments |

If a file fails, the admin page says why, such as a missing date in the name or no email column. Fix the file, or select **Load again** after fixing the cause. If your form words a question differently, add the wording to `COLUMN_PATTERNS` at the top of `importer/drive_import.py`.

**How imported data appears in reports.** Google Form answers don't record each person's name or gender, so imported people show as **Not recorded** in the gender charts. Without an age they show as **Adult, age unknown** or **Child, age unknown**. The respondent's name goes on the first adult. Children's exact ages are used when the form asked for them. Family, adult and children totals are exact.

**Running it without GitHub.** The importer runs on any computer with Python: `pip install -r importer/requirements.txt`, set the three values as environment variables, and run `python importer/drive_import.py`, for example from cron. With Google Drive for desktop you can skip the robot account: `python importer/drive_import.py --local-folder "path/to/the/synced/folder"`.

## Running a monthly event

1. In **admin.html > Events**, create the event. Registration opens immediately.
2. Share the form link. One link works for every event, and families choose from the open events.
3. On the day, open **Registrations and check-in** on a phone and tick people as they arrive.
4. In **Reports**, switch between **Registered** and **Attended**, and between one event and all events.
5. Close registration in **Events** when you're done.

Age groups are 0-5, 6-12, 13-17, 18-35, 36-60 and 61+. To change them, edit `age_group` in `migration-002-drive-import.sql` and `AGE_GROUPS` in `admin.js` together, before collecting data.

## Privacy

The database holds names, ages and genders of children, so treat it as sensitive.

- Only people listed in `admins` can read the data. The public form can add a registration but can't read any.
- Rewrite the consent sentence in `index.html` to match OAF's privacy notice, and add a link to it.
- Decide how long you keep data. Deleting an event in the admin page permanently deletes its registrations.
- To remove one family on request, select **Delete** next to it in **Registrations and check-in**.
- Exported CSV files, and the response files in the Drive folder, contain the same personal data, so store them carefully. You can delete files from the folder once they're loaded; the data stays in the database.
- The GitHub repository is public, so its Actions logs are too. The importer prints only file names and counts, never names or emails. Keep personal details out of file names.
- Keep the service account key file and the database password out of the repository. They belong only in GitHub's secrets.
