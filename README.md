# Renovation Estimation Agent

A browser-first UK residential renovation estimation web application built with **React 19, TypeScript, and Vite**, paired with an optional **Vercel Serverless API + Vercel Blob** backend for lightweight PIN-gated sharing and versioned collaboration.

Upload floor plans (PDF or image) or enter room dimensions manually, configure room-by-room specifications against an editable UK cost catalog, review an interactive Bill of Quantities (BoQ) and Material Schedule, export client-ready reports, and share live versioned snapshots with clients or contractors.

<!--
[Live Demo](https://your-deployment-url.vercel.app)
![Renovation Estimation Agent Demo](./path-to-hero-screenshot-or-demo.gif)
-->

> **New here?** See the [1-Page Quick Start User Guide](USER_GUIDE.md) for step-by-step instructions on using the app.

---

## Key Features

- **Floor Plan Takeoff (`Design agent/`):**
  - Multi-layer extraction pipeline supporting **Vector PDF** (`pdfjs-dist`), multi-orientation **OCR** (`tesseract.js`), and optional **Gemini Vision (`gemini-2.5-flash`)** fallback.
  - Extracts room names, lengths, widths, ceiling heights, floor areas, and flags missing dimensions or unnamed rooms against a side-by-side plan viewer.
- **Measurement → Specification → Bill of Quantities → Material Schedule (`project agent/`, `library agent/`):**
  - Supports both **Quick Estimate** (`£900` / `£1,250` / `£2,000` per m² presets) and **Detailed Room-by-Room** mode.
  - Calculates floor area, gross/net wall area, standard door (`2.1 × 0.9 m`) and window (`H = 1.5 m`) deductions, external wall perimeter, and 45° pitched gable area.
  - Separates **Material** and **Labour** unit rates with customizable per-user overrides and custom catalog items.
  - Supports **editable BoQ cells** with reverse-sync back to Specification, configurable contingency (default 10%), and optional 20% VAT.
- **Client-Side Report Exports (`project agent/exporters.ts`):**
  - Export formatted **XLSX** (`exceljs`), **CSV**, and **PDF** (`jspdf` + `jspdf-autotable`) for both Bill of Quantities and Material Schedule.
- **Zero-Backend Personal Workspace OR Optional Cloud Auth (`project agent/storage.ts`):**
  - Works immediately out of the box using browser `localStorage` isolated per email (`Local account` mode).
  - Automatically switches to **Firebase Authentication + Cloud Firestore** when `VITE_FIREBASE_*` environment variables are provided.
- **Live Cloud Sharing, Lightweight PIN Gate & Versioning (`api/share.ts`, `project agent/shareClient.ts`):**
  - Share any project (including uploaded floor plans) via `?share=<shareId>` on **Vercel Blob**.
  - **Lightweight Privacy PIN Gate:** Optional PIN set by the project owner (hashed client-side via SHA-256 before transmission and verified by `/api/share`) keeps rooms, floor plans, and costs behind a pop-up PIN prompt in the app UI until unlocked. *(Designed as a lightweight privacy gate for sharing rather than full user authentication.)*
  - **Immutable Version History (`V1`, `V2`, `V3`…):** Save named snapshots (`savedBy` author + optional note), switch versions in-app, and copy either an **Always-Latest** link (`?share=<id>`) or a **Pinned Snapshot** link (`?share=<id>&v=N`).
  - **Auto-Sync & Conflict Detection:** Re-opening a shared project from the `Projects` tab automatically pulls newer cloud updates or alerts you if local and cloud edits diverged (`409 Conflict` protection).

---

## Project Architecture

```text
renovation-estimation-agent/
├── UI agent/              # React 19 SPA UI, styling, mockup reference
├── Design agent/          # 4-layer floor-plan parser (PDF vectors, OCR, Gemini Vision)
├── project agent/         # Geometry engine, BoQ/spec sync, exporters, storage & share client
├── library agent/         # UK master cost catalog (cost_catalog.json) & merge helpers
├── api/                   # Vercel Serverless Function (api/share.ts) backed by @vercel/blob
├── architecture/          # System architecture documentation
├── LICENSE                # MIT License
├── README.md              # Project overview & setup guide
├── SECURITY.md            # Security policy & vulnerability reporting
├── USER_GUIDE.md          # 1-page quick start guide
├── index.html             # Vite entrypoint
├── vite.config.ts         # Vite configuration
└── tsconfig.json          # Strict TypeScript config
```

For a detailed module diagram, see [architecture/2026-11-15.md](architecture/2026-11-15.md).

---

## Getting Started (Local Development)

### Prerequisites
- **Node.js** 20+ (tested with Vite 8 & TypeScript 7 preview toolchain)
- **npm**

### Install & Run

```bash
git clone https://github.com/applecheers12-code/rennovation_estimation_public.git
cd rennovation_estimation_public
npm install
npm run dev
```

Open `http://localhost:5173` (or `http://127.0.0.1:5173`).

> **Note on local API routes:** `npm run dev` starts the Vite frontend only. To test the `/api/share` cloud-sharing serverless route locally, run **`vercel dev`** (with `BLOB_READ_WRITE_TOKEN` configured).

### Tesseract OCR Language Data (`eng.traineddata`)

`*.traineddata` files are excluded from Git in [.gitignore](.gitignore). While `Design agent/designAgent.ts` calls `tesseract.js` `createWorker('eng', ...)` without a custom `langPath` (so browser OCR falls back to fetching `eng` from CDN automatically), you can download the official fast English model directly to the project root (`./eng.traineddata`) for local reference:

```bash
curl -fsSL -o eng.traineddata https://github.com/tesseract-ocr/tessdata_fast/raw/main/eng.traineddata
```

### Test & Build

```bash
# Run Vitest unit tests
npm test

# Typecheck + production Vite build (outputs to dist/)
npm run build
```

---

## Environment Variables

Copy [.env.example](.env.example) to `.env.local` only if you want optional cloud services. **Do not commit `.env*` files** (ignored by [.gitignore](.gitignore)).

| Variable | Required? | Where Used | Purpose |
| --- | --- | --- | --- |
| `BLOB_READ_WRITE_TOKEN` | Only for Cloud Share (`api/share.ts`) | Vercel Server / `vercel dev` | Automatically provided by Vercel when you connect a **Vercel Blob** store (`Storage → Blob`). |
| `VITE_GEMINI_API_KEY` | Optional | Client (`Design agent/designAgent.ts`) | Enables Gemini 2.5 Flash Vision fallback during floor-plan parsing. |
| `VITE_FIREBASE_API_KEY` | Optional | Client (`project agent/storage.ts`) | Enables Firebase Auth & Cloud Firestore persistence (app defaults to local storage if omitted). |
| `VITE_FIREBASE_AUTH_DOMAIN` | Optional | Client (`project agent/storage.ts`) | Firebase project auth domain. |
| `VITE_FIREBASE_PROJECT_ID` | Optional | Client (`project agent/storage.ts`) | Firebase project ID (required alongside `VITE_FIREBASE_API_KEY` to activate Firebase mode). |
| `VITE_FIREBASE_STORAGE_BUCKET` | Optional | Client (`project agent/storage.ts`) | Firebase storage bucket. |
| `VITE_FIREBASE_APP_ID` | Optional | Client (`project agent/storage.ts`) | Firebase web app ID. |

> **Security Warning (`VITE_GEMINI_API_KEY`):** Vite embeds all `VITE_*` environment variables directly into the client-side JavaScript bundle served to browsers. If you set `VITE_GEMINI_API_KEY` for a public deployment, restrict the key by **HTTP referrer** in Google AI Studio / Google Cloud Console, or reserve it for local/personal use only.

---

## Deploying to Vercel

1. Import the repository into **Vercel** (framework preset: **Vite**).
2. In your Vercel project dashboard, go to **Storage → Create Database → Blob** and connect the Blob store to your project (this sets `BLOB_READ_WRITE_TOKEN` automatically).
3. Deploy to Production (note: Vercel **Preview** deployments may enforce Vercel Deployment Protection sign-in for external collaborators, whereas **Production** allows public access to `?share=...` links behind your app's lightweight View PIN privacy gate).

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 8
- **Floor-Plan Processing:** `pdfjs-dist`, `tesseract.js`
- **Exports:** `exceljs`, `jspdf`, `jspdf-autotable`
- **Cloud Storage & Auth:** `@vercel/blob`, `@vercel/node`, `firebase`
- **Testing:** `vitest`

---

## Security

To report a vulnerability privately or review security boundaries, see [SECURITY.md](SECURITY.md).

---

## License

Licensed under the [MIT License](LICENSE).
