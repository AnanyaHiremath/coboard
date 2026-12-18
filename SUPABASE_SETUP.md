# CoBoard — Supabase Setup & Deployment Guide

Your frontend is already wired to your Supabase project (`https://ukvgmhiceoriwrpamwuj.supabase.co`).  
Complete these **3 quick steps** inside your Supabase Dashboard so login, per-user saving, live online users, and the Admin Panel work for real.

---

## Step 1: Run the Database Schema
1. Open your project in **Supabase Dashboard** → **SQL Editor** → **New query**.
2. Copy the entire contents of [`supabase/schema.sql`](supabase/schema.sql) and paste it into the editor.
3. Click **Run** (confirm it shows **Success. No rows returned**).

This creates:
- `public.profiles` (role, `is_active`, `last_seen_at`)
- `public.documents` (1 private note per user)
- `public.boards` (1 private whiteboard per user)
- Row Level Security (RLS) policies enforcing strict per-user privacy and blocking deactivated users
- `public.get_admin_user_summary()` RPC for the Admin Panel (shows activity metadata **without** exposing users' private note text)
- Realtime updates on `public.profiles`

### Step 1B: Enable Shared Workspaces & Live Collaboration
1. In **Supabase Dashboard** → **SQL Editor** → **New query**, paste the contents of [`supabase/add_sharing.sql`](supabase/add_sharing.sql) and click **Run**.
2. This adds `public.workspace_shares`, collaborator RLS policies (`private.can_access_workspace`), `get_invitable_users()`, `get_my_workspace_shares()`, and Realtime updates for live invites & edits.

---

## Step 2: Create Your 4 Users + 1 Admin Account
1. Go to **Supabase Dashboard** → **Authentication** → **Users** → **Add user** → **Create new user**.
2. Check **Auto Confirm User** for each one so you can sign in immediately without email confirmation.
3. Create these 5 accounts (choose your own strong passwords — never commit passwords to Git!):
   - `admin@coboard.app` *(automatically promoted to `role = 'admin'` by the trigger!)*
   - `user1@coboard.app`
   - `user2@coboard.app`
   - `user3@coboard.app`
   - `user4@coboard.app`

> **Want a different admin email?** Run this one-line query in SQL Editor after creating that user:
> ```sql
> update public.profiles set role = 'admin' where email = 'your-admin@example.com';
> ```

> **Optional (recommended for fixed demo accounts):** Under **Authentication** → **Providers** → **Email**, you can disable **Allow new users to sign up** under **Sign In / Providers** → **Auth Settings** so only your 5 pre-created accounts can log in.

---

## Step 3: Verify Multi-User & Admin Behavior
1. Start the local server (from project root):
   ```powershell
   python -m http.server 8000 --bind 127.0.0.1
   ```
2. Open `http://127.0.0.1:8000/login.html`.
3. Test concurrent users:
   - Log in as `user1@coboard.app` in a normal browser window.
   - Log in as `user2@coboard.app` in an **Incognito / Private** window (or a second browser / phone).
   - Log in as `admin@coboard.app` in a third browser profile.
4. Confirm:
   - User 1 and User 2 see **only their own** notes and whiteboards.
   - Admin sees **both users Online in real time** inside `admin.html`.
   - Clicking **Deactivate** next to User 2 signs User 2 out automatically and blocks them from logging back in until you click **Activate**.

---

## Step 4: Deploy to Vercel or Netlify (When Ready)
Because CoBoard is clean static HTML/CSS/JS at the project root:
- **Vercel:** Push this folder to GitHub → **Add New Project** → Framework Preset: `Other` → Root Directory: `./` → **Deploy**.
- **Netlify:** Push to GitHub (or drag-and-drop the folder) → Publish directory: `.` → **Deploy**.
- No build command or backend server is required!
- After deploying, add your deployed URL (e.g. `https://your-app.vercel.app`) in **Supabase Dashboard** → **Authentication** → **URL Configuration** → **Site URL**.
