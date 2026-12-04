# Minecraft Admin HQ

Web dashboard for Minecraft Paper server staff.

Features:
- Staff login with Staff ID + rotating 10-character code (changes every 30 seconds)
- Real-time overview (players, TPS, etc.)
- Staff chat
- Punishment logging
- Command logs
- Video evidence uploads

## Quick Deploy (Railway – Recommended)

1. Go to [https://railway.app](https://railway.app) and sign in with GitHub
2. Click **New Project** → **Deploy from GitHub repo**
3. Select the repository `minecraft-admin-hq`
4. Railway will detect the Node.js app automatically
5. After deploy, open the generated public URL
6. Check the **Deploy Logs** — it will print your first **Owner Staff ID**
7. Use that Staff ID + the rotating code to log in

### Important Environment Variables (recommended)

In Railway → your service → Variables:

```
MASTER_SECRET=make-this-a-long-random-string-here
```

## Local Development

```bash
npm install
node server.js
```

Then open http://localhost:3000

## How Staff Login Works

1. Owner logs in and goes to **Staff Management**
2. Creates a new staff member → gets a Staff ID (example: `STF-A1B2C3D4`)
3. Give that Staff ID to the staff member
4. Staff goes to the website
5. Enters their Staff ID + the current 10-character code (changes every 30 seconds)
6. There is also a “Need your current code?” button on the login page
