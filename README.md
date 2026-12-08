# Gym Tracker

A mobile-first web app for a workout plan, set/cardio logging and a diet plan. Each person signs in with Google, and their data lives in a Google Sheet (`Gym & Diet Tracker`) **in their own Drive**. It's a static site with no backend, no database and no secrets, hosted on Vercel.

## One-time setup

1. **Google Cloud Console:** create a project, then enable the **Google Sheets API** and **Google Drive API**.
2. **OAuth consent screen:** choose External and leave it in **Testing** (don't publish). Add the scope `.../auth/drive.file` and add both Gmail addresses as **test users**. That list is the allowlist of who can sign in.
3. **Credentials → Create OAuth client ID → Web application.** Create two clients:
   - `gym-dev`: Authorized JavaScript origins = `http://localhost:3000`
   - `gym-prod`: Authorized JavaScript origins = `https://<your-app>.vercel.app` only
4. Paste both client IDs into `CLIENT_ID` at the top of `app.js`. Client IDs are public by design; there's no client secret or API key anywhere.
5. Deploy: `npx vercel --prod`, or import the GitHub repo in Vercel (framework preset "Other", no build command).

### Deploy hardening

Anyone who can deploy to the prod domain can run code that asks for both of your tokens, so:
- Turn on 2FA for GitHub and Vercel.
- Protect the `main` branch, and make sure only you can promote to production.
- Keep `localhost` out of the prod OAuth client.

## Develop

```sh
npm test        # node --test, pure logic in logic.js
npm run dev     # http://localhost:3000
```

## The sheet

Tabs are created automatically on first sign-in. You can view or chart them in Google Sheets at any time.

| Tab | Columns |
|---|---|
| Workouts | Day, Exercise, Type, Sets, Target reps, Target weight (kg), Notes |
| Diet | Day, Meal, Time, Food, Quantity, Calories, Protein (g) |
| StrengthLog | ID, Timestamp, Date, Exercise, Set #, Reps, Weight (kg), Notes |
| CardioLog | ID, Timestamp, Date, Activity, Duration (min), Distance (km), Resistance/Level, Incline (%), Speed (km/h), Notes |
| FoodLog | ID, Timestamp, Date, Food, Quantity, Calories, Protein (g) |

The app finds the sheet by a hidden Drive property, not by name, so renaming or moving it is fine. Don't rename the tabs, though.

## Security rules for the code

- The access token lives in memory only: never in localStorage, sessionStorage, the URL or logs.
- Sheet data is rendered only through `textContent` / `createElement`. Never use `innerHTML` with any data.
- Every write uses `valueInputOption=RAW`, so text like `=IMPORTXML(...)` stays literal.
- Everything stored locally is keyed `gt:<google permissionId>:…`. The offline queue only flushes to its owner's sheet.
- There are no third-party scripts besides Google Identity Services, and no analytics. Fonts come from Google Fonts (CSS + font files only).
- `vercel.json` sets the CSP. Keep COOP at `same-origin-allow-popups`: `same-origin` breaks the sign-in popup.
