<div align="center">

<img src="./PRISM-ai--web/public/logo-full.png" alt="PRISM-AI Logo" width="380" />

# PRISM-AI — Primary School Intelligent Student Management & Predictive Analytics Ecosystem

**Next-Generation Edge AI Facial Recognition Attendance, Emotion Analysis & School Administration Platform**

[![React](https://img.shields.io/badge/React-19.2-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-8.0-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![Express](https://img.shields.io/badge/Express-5.2-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL%20%2B%20Auth-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![InsightFace](https://img.shields.io/badge/InsightFace-SCRFD%20%2B%20ArcFace-FF6F00)](https://github.com/deepinsight/insightface)
[![YOLOv8](https://img.shields.io/badge/YOLOv8-Emotion%20Engine-00FFFF)](https://ultralytics.com)
[![DirectML](https://img.shields.io/badge/Hardware-DirectX%2012%20GPU-blue)](https://onnxruntime.ai/docs/execution-providers/DirectML-ExecutionProvider.html)

</div>

---

## 📖 Table of Contents
- [About PRISM-AI](#-about-prism-ai)
- [System Architecture](#-system-architecture)
- [Core Features](#-core-features)
- [Technology Stack](#-technology-stack)
- [Repository Structure](#-repository-structure)
- [Hardware & Software Prerequisites](#-hardware--software-prerequisites)
- [Getting Started & Installation](#-getting-started--installation)
- [Role-Based Access Control (RBAC)](#-role-based-access-control-rbac)
- [Database Migrations & Demo Data](#4-apply-database-migrations)
- [Demo Credentials](#-demo-credentials)
- [Troubleshooting & FAQ](#-troubleshooting--faq)

---

## 🌟 About PRISM-AI

**PRISM-AI** is an automated school attendance and engagement monitoring platform tailored for Malaysian primary schools (following the standard **KSSR** curriculum). 

Traditional school roll calls suffer from manual data entry errors, lost lesson time, and a lack of real-time visibility for parents and administrators. PRISM-AI replaces outdated paper registers and barcode cards with **real-time edge AI facial recognition** and **affective engagement tracking** in the classroom during lessons, seamlessly integrated into a hosted PostgreSQL database with role-based parental and administrative portals.

### 🎯 Key Objectives
1. **Frictionless Classroom Attendance**: Recognize enrolled pupils as the classroom camera sees them during lessons, marking them present automatically (late after the configured cut-off time), while teachers always keep the manual roll call as a fallback.
2. **Student Well-being & Engagement Tracking**: Detect student affective states and calculate classroom engagement rates to flag students at academic or emotional risk early.
3. **Teacher Scoping & Data Privacy**: Limit teachers to viewing and marking attendance for their homeroom classes and for classes in the year groups where they teach a subject. This is enforced in the UI, in the Express server, and by PostgreSQL Row Level Security (RLS) for direct database access.
4. **Parent Transparency & Peace of Mind**: Provide parents with a dedicated mobile-friendly portal displaying arrival times, the attendance rate for the last 7 days, and the homeroom teacher's name and phone number (if recorded).

---

## 🏛 System Architecture

The project consists of 4 distinct operational tiers working in concert:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           BROWSER CLIENT (React 19)                         │
│                    Running on Vite Dev Server (Port 5173)                   │
└──────────────────┬───────────────────────────────────────┬──────────────────┘
                   │ /api/* proxied                        │ /stream proxied
                   ▼                                       ▼
┌──────────────────────────────────────┐  ┌───────────────────────────────────┐
│       EXPRESS BRIDGE SERVER          │  │       PYTHON EDGE AI SERVICE      │
│      Node.js Express (Port 3001)     │  │   InsightFace + YOLO (Port 5174)  │
│                                      │  │                                   │
│ • Secure Supabase Service Key        │  │ • DirectML DirectX 12 GPU Accel.  │
│ • Spawns & monitors Python AI        │  │ • 640x640 SCRFD Face Detection    │
│ • Dedupes & saves arrival records    │  │ • 512D ArcFace Cosine Recognition │
│ • Audit logging & fanout notices     │  │ • Face-Crop Emotion Analysis      │
│ • Admin user creation & management   │  │ • Real-time MJPEG live stream     │
└─────────┬──────────────────▲─────────┘  └─────────────────┬─────────────────┘
          │                  │ POST /api/attendance         │
          │                  │ (every 10s)                  │
          │                  └──────────────────────────────┘
          │ Supabase JS API
          ▼
┌──────────────────────────────────────┐
│          HOSTED SUPABASE             │
│      PostgreSQL 15+ & Auth & RLS     │
│                                      │
│ • Ordered SQL Migrations             │
│ • User Role Security Policies        │
│ • Automated profile creation trigger │
│ • Biometric PDPA consent ledger      │
└──────────────────────────────────────┘
```

---

## ✨ Core Features

### 1. 📷 Take Attendance (AI Camera Service)
- **Live Facial Recognition**: Utilizes InsightFace `buffalo_l` (SCRFD detector + ArcFace 512-dimensional embeddings).
- **GPU Accelerated**: Runs on Windows using `onnxruntime-directml` (compatible with NVIDIA, AMD, and Intel integrated DirectX 12 GPUs). The live picture targets 25-30 FPS; recognition runs separately at a lower rate.
- **Child-Process Supervision**: Teachers start and stop the AI directly from the web interface without touching the terminal. The Express bridge auto-monitors process health.

### 2. 🧠 Affective Emotion & Engagement Engine
- **YOLOv8 Emotion Engine (`emotion_4class_v1.onnx`)**: Extracts face crops during lessons and classifies each visible pupil into one of four feeling labels (focused, happy, upset, worried), storing one reading per pupil every 10 seconds; a pupil out of view for a minute is recorded as not engaged for that stretch. Readings feed a same-day warning flag and a two-week warning score (low, watch, high) visible only to teachers and the school administrator, never to parents.
- **Engagement Scoring**: Aggregates attentiveness percentages across classes to identify disengagement trends.
- **Dedicated Engagement Dashboard**: Pick a date to see engagement metrics and risk badges grouped by class. Each pupil's 30-day trend is on their student profile.

### 3. 📋 Manual Attendance Fallback
- **Safety Roll-Call**: Full manual fallback view (`/dashboard/attendance`) organized by Year and Class Section.
- **Per-Student Edit Modal**: On the Dashboard, adjust individual statuses (`present`, `late`, `absent`) and record checkout departure times (`time_out`).
- **Bulk Mark Present**: **Mark All Present** on the teacher Dashboard marks every pupil in the current view after a confirmation, and skips pupils the camera already marked today. It adds an audit log entry and notifies parents.

### 4. 🏫 Academic Management & Access Control
- **Year & Section Hierarchy**: 6 standard Malaysian academic years (Year 1 to Year 6) with 5 classes each (`Bestari`, `Bijak`, `Cerdas`, `Cerdik`, `Pandai`) — 30 active sections.
- **Teacher Scoping**: Teachers can view and mark attendance for their homeroom classes and for classes in the year groups where they teach a subject. Other classes trigger an **Access Restricted** gate.
- **Cross-Class Comparisons**: School-wide attendance rate comparisons across academic years and sections (restricted to Administrators).

### 5. 👨‍👩‍👧 Parent Portal
- **Child-Centric Dashboard**: Parents sign in to view their child’s live attendance status, arrival timestamps, a 7-day summary, an attendance calendar and recent history.
- **Teacher Contact Card**: Shows the homeroom teacher's name and, if recorded, phone number.
- **PDPA & Biometric Consent**: Parents review and accept the data protection policies, and can give, refuse or withdraw biometric consent for each child. Decisions are kept in a consent ledger.

### 6. 📊 Reports & Data Exporting
- **Print-Optimized Summaries**: Clean, formatted print stylesheets for school records.
- **CSV & PDF Exports**: One-click download of attendance registers generated client-side using `jspdf` and `jspdf-autotable`.

---

## 🛠 Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 19, Vite 8, React Router v7, Lucide Icons, Recharts, jsPDF, PapaParse |
| **Styling** | Handcrafted Almanac Design System, Vanilla CSS, Custom CSS Variables, Glassmorphism |
| **Backend Bridge** | Express 5, Node.js 20+, `@supabase/supabase-js`, CORS, Dotenv |
| **Edge AI** | Python 3.11, InsightFace (SCRFD + ArcFace), OpenCV, ONNX Runtime (DirectML on Windows, CUDA on Linux), YOLOv8 emotion model (ONNX) |
| **Database & Auth** | Supabase (PostgreSQL 15+, Row Level Security, Auth, Triggers, RLS Policies) |

---

## 📁 Repository Structure

```
PRISM-AI/
├── PRISM-ai--web/             # React 19 Frontend application
│   ├── public/                # Static assets, favicon, brand logos
│   │   ├── logo.png           # PRISM-AI geometric emblem
│   │   └── logo-full.png      # Full logo with typography
│   ├── src/
│   │   ├── components/        # Reusable UI components (Modals, Toast, Skeleton, etc.)
│   │   ├── contexts/          # Auth and global application state
│   │   ├── hooks/             # Custom Supabase data hooks (useStudents, useAttendance, etc.)
│   │   ├── layouts/           # DashboardLayout (Sidebar, Topbar, ScopeContext)
│   │   ├── pages/             # Route views (Dashboard, Camera, Attendance, Students, etc.)
│   │   └── lib/               # Utility functions and rate calculators
│   ├── package.json
│   └── vite.config.js         # API and MJPEG stream reverse-proxy config
├── server/                    # Node.js Express 5 API bridge
│   ├── server.js              # Server entry point (port 3001) & AI child process supervisor
│   ├── package.json
│   └── .env.example
├── ai-service/edge/           # Python edge facial recognition & emotion service
│   ├── face_recognition.py    # Main camera capture, SCRFD detection, ArcFace embeddings
│   ├── enroll_student.py      # Interactive face enrollment CLI utility
│   ├── requirements.txt       # Python dependencies (onnxruntime-directml, insightface)
│   └── emotion_4class_v1.onnx # YOLOv8 4-class emotion model in use (retrained in ai-service/training/)
├── supabase/                  # Database definitions
│   ├── migrations/            # SQL migrations, run in filename order
│   └── seed.sql               # Reference seed data (Years, Subjects, Class Sections)
├── scripts/                   # One-shot database seeder and randomization utilities
│   ├── migrate-mock-data.mjs  # Generates real auth users and seeds mock school history
│   ├── randomize-classes.cjs  # Randomizes teacher assignments across all 30 classes
│   └── assign-15-teachers.cjs # Balances 15 active teachers across class sections
├── SETUP.md                   # Comprehensive fresh-machine setup manual
└── SESSION_SUMMARY.md         # Detailed session archives & architectural log
```

---

## 💻 Hardware & Software Prerequisites

| Tool | Recommended Version | Purpose |
|---|---|---|
| **Node.js** | **20.19+** or **22.12+** (including v24) | Vite frontend dev server, Express bridge, database seeders |
| **Python** | **3.11** | InsightFace, OpenCV, ONNX Runtime edge vision pipeline |
| **Camera** | Any USB / integrated webcam, or a network camera (RTSP/HTTP) | Face recognition and live stream feed |
| **GPU** | DirectX 12 capable (Windows) or CUDA (Linux) | **Required for face recognition** (DirectML on Windows, CUDA on Linux; no CPU fallback). The emotion model runs on the CPU |
| **Supabase** | Free tier or hosted | PostgreSQL database, Auth, and Storage |

---

## 🚀 Getting Started & Installation

### 1. Clone the Repository
```bash
git clone https://github.com/UMAR-ZHARIEF/PRISM-AI-FYP2.git
cd PRISM-AI-FYP2
```

### 2. Configure Environment Files
Copy the provided examples:

```powershell
# Windows PowerShell
Copy-Item PRISM-ai--web\.env.local.example PRISM-ai--web\.env.local
Copy-Item server\.env.example server\.env
```

Fill in your project credentials from your **Supabase Dashboard → Project Settings → API**:
- **`PRISM-ai--web/.env.local`** (Public anon key for browser RLS queries):
  ```ini
  VITE_SUPABASE_URL=https://your-project-ref.supabase.co
  VITE_SUPABASE_ANON_KEY=your-publishable-anon-key
  ```
- **`server/.env`** (Secret service-role key for administrative bridge operations):
  ```ini
  SUPABASE_URL=https://your-project-ref.supabase.co
  SUPABASE_SECRET_KEY=sb_secret_your-secret-service-key
  AI_BRIDGE_KEY=a-long-random-string
  STREAM_TICKET_SECRET=another-long-random-string
  ```
  Make up the last two values yourself. `AI_BRIDGE_KEY` is required for the camera: without it **Start AI** cannot open the camera and the server rejects detections. `STREAM_TICKET_SECRET` protects the live picture; if it is empty, the picture still works but anyone who can reach the stream address can view it. The other settings in `server/.env.example` (email digest, camera source) are optional.

### 3. Install Dependencies

```powershell
# Frontend
cd PRISM-ai--web
npm install
cd ..

# Express Bridge
cd server
npm install
cd ..

# Python Edge AI Virtual Environment
cd ai-service\edge
py -3.11 -m venv venv
.\venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
cd ..\..
```

### 4. Apply Database Migrations
In your Supabase dashboard, open the **SQL Editor** and run **every** `.sql` file in `supabase/migrations/`, one at a time, in filename order. Start with `0001_initial_schema.sql` and do not stop before the last file in the folder. Two numbers (`0003` and `0005`) are used by two files each; run both.

Then run `supabase/seed.sql` to populate years, subjects, and the 30 class sections.

The newest files matter: without `0027_emotion_four_class_labels.sql` the database rejects the emotion model's labels (focused, happy, upset, worried), and without `0028_policy_four_feeling_labels.sql` users cannot accept the current privacy policy. On a new database, `0029_policy_initial_dates.sql` stops the app asking users to accept the terms again and again. `0031_student_photos_read_access.sql` stops parents from opening pupil photos. `0032_active_staff_and_photo_scope.sql` ends the access of deactivated accounts at once.

**Updating an existing database:** run only the files it does not have yet, in the same order, and check these first:
- `0006_remove_assistant_teacher_scoping.sql` deletes the old demo account `rina@prismai.edu`, if it exists.
- `0026_lock_user_roles.sql`: deploy the current `server/server.js` and restart the server **before** running it. With an older server, every user added in the Admin Panel becomes a parent.
- `0028_policy_four_feeling_labels.sql`: every user must accept the privacy policy again, and feeling readings pause for each child until a parent agrees to the new biometric notice.
- Do not re-run an older file on its own, because it can undo a newer one. For example, `0001` brings back the sign-up rule that `0026` replaces. If you re-run a file, re-run every later file too, in order, but skip `0009` once readings with the four new labels are stored: it fails then, and `0027` already includes its labels.

*(Optional)* Run the demo mock seeder to populate realistic student histories. It does not read `server/.env`, so set its variables in the same terminal. `STAFF_PASSWORD` is required and becomes the password of every demo staff account:
```powershell
cd scripts
npm install
$env:SUPABASE_URL = "https://your-project-ref.supabase.co"
$env:SUPABASE_SECRET_KEY = "sb_secret_your-secret-service-key"
$env:STAFF_PASSWORD = "choose-a-temporary-password"
node migrate-mock-data.mjs
cd ..
```

Without the demo data, create your first admin by hand: see "No demo data? Create one admin by hand" in [`SETUP.md`](SETUP.md).

---

## 🏃 Running the Application

Open two terminal windows:

### Terminal 1: Start Express Bridge
```powershell
cd server
npm start
# Runs on http://localhost:3001
```

### Terminal 2: Start React Frontend
```powershell
cd PRISM-ai--web
npm run dev
# Serves on http://localhost:5173
```

### Launching the AI Camera
1. Navigate to **http://localhost:5173** and sign in as a **Teacher**. Admins cannot open this page; they can restart the AI, or force-stop a leftover AI process, from the **Admin Panel**.
2. Go to **Take Attendance** (`/dashboard/camera`) in the navigation bar.
3. Click **Start AI**. The Express bridge automatically spawns the Python service using DirectML GPU acceleration and streams the annotated MJPEG feed directly to your browser.
4. Click **Stop AI** when roll call concludes.

---

## 👥 Role-Based Access Control (RBAC)

PRISM-AI uses role-based authorization enforced in the UI, in the Express server, and by PostgreSQL Row Level Security for direct database access. Teachers can view and mark attendance for their homeroom classes and for classes in the year groups where they teach a subject. Not everything is limited by class: some staff data is readable by all staff.

| Feature / Page | Administrator | Teacher | Parent |
|---|:---:|:---:|:---:|
| **Dashboard** | Full School View | Homeroom Classes Only | ❌ (Redirected) |
| **Take Attendance (AI Camera)** | ❌ (Restart / force-stop in Admin Panel only) | ✅ Full Access | ❌ |
| **Manual Attendance** | ✅ All Classes (direct link `/dashboard/attendance`, not in the menu) | ✅ Homeroom + Taught Year Groups | ❌ |
| **Students Roster** | ✅ Full School | ✅ Homeroom + Taught Year Groups | ❌ |
| **Class Comparison** | ✅ Full Access | ❌ Restricted | ❌ |
| **Attendance Reports** | ✅ All Classes | ✅ Homeroom by default; can pick taught year groups (needs a homeroom class) | ❌ |
| **Face Registration** | ✅ Add / Delete | ❌ (Sees registered status only) | ❌ |
| **Parent Portal** | ❌ | ❌ | ✅ Linked Child Only |

---

## 🔑 Demo Credentials

These accounts exist only after you run the demo seeder (`scripts/migrate-mock-data.mjs`, see [step 4](#4-apply-database-migrations)). The password of every new staff account is the value you set in `STAFF_PASSWORD`; there is no default. The seeder does not change the password of an account that already exists.

The seeder creates 43 staff accounts: 1 administrator, 30 homeroom teachers (one per class) and 12 subject teachers. Examples:

| Role | Name | Email | Permissions |
|---|---|---|---|
| **Administrator** | Admin Hafiz | `hafiz@prismai.edu` | Full School Management & User Administration |
| **Teacher** | Cikgu Rubiah | `rubiah@prismai.edu` | Homeroom Teacher for Year 5 Cerdik |
| **Teacher** | Cikgu Fauziah | `fauziah@prismai.edu` | Homeroom Teacher for Year 4 Cerdas |
| **Teacher** | Cikgu Jamilah | `jamilah@prismai.edu` | Homeroom Teacher for Year 2 Pandai |

The seeder also creates one parent account for each parent email in the demo data, for example `razak@email.com` (Encik Razak, parent of Ahmad Irfan in Year 1 Bestari). Each parent account gets a random password that is not shown. To sign in as a parent, first reset that account's password as an administrator in **Admin Panel → User Management**.

---

## ❓ Troubleshooting & FAQ

#### 1. Why does the AI service say "Incompatible hardware — GPU required"?
InsightFace and ArcFace embeddings are computationally heavy. CPU fallback is deliberately disabled for face recognition, because it would be too slow for live use. Only the emotion model runs on the CPU, on purpose, so that it does not compete with face recognition for the GPU. On Windows, ensure you have a DirectX 12 compatible GPU (NVIDIA, AMD, or Intel integrated) and that `onnxruntime-directml` is installed in `ai-service/edge/venv`.

#### 2. Why does the camera feed say "Unknown" for all students?
Face embeddings are biometric data and are intentionally **gitignored** (`enrolled_students.json`). To register a face:
1. Make sure the parent has given biometric consent in the Parent Portal. Enrolment is blocked without it.
2. Sign in as an **Admin** and go to **Admin Panel → Face Registration**.
3. Select the student, then click **Start Enrollment** (this device's camera) or **Enroll from classroom camera**, and follow the on-screen steps.

You do not need to stop the AI first. Enrolling from the classroom camera pauses a running AI and starts it again afterwards. After **Start Enrollment**, a running AI restarts by itself to load the new face (about 30 seconds). If the student still shows as "Unknown", a teacher can click **Stop AI** and then **Start AI**.

#### 3. How do I test the production build?
```powershell
cd PRISM-ai--web
npm run build
npm run preview
```

---

## 📄 License & Attribution

Developed as a Final Year Project (FYP) for Primary School Intelligent Student Management.  
Distributed under the MIT License.
