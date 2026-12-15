# Security Policy

## Supported Versions

Security updates are applied to the latest code on the `main` branch of `rennovation_estimation_public`.

| Version / Branch | Supported |
| --- | --- |
| `main` (latest) | :white_check_mark: |
| Older commits / unmaintained forks | :x: |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Pull Requests.**

Report suspected vulnerabilities privately via GitHub Security Advisories:

- **GitHub Private Vulnerability Reporting:**  
  https://github.com/applecheers12-code/rennovation_estimation_public/security/advisories/new

*(If Private Vulnerability Reporting is not enabled yet on a fork, contact the repository maintainer privately via GitHub rather than opening a public issue.)*

### What to Include
- Clear description of the vulnerability and affected file(s) or endpoint (`api/share.ts`, `project agent/`, `Design agent/`, etc.)
- Step-by-step reproduction steps or a minimal proof of concept
- Potential impact (e.g. data exposure, XSS, unauthorized write/bypass)

### Response Expectations & Safe Testing
- We aim to acknowledge reports within **5 business days** and coordinate a fix before public disclosure.
- Please test only against your own local instance or your own test share IDs — do not attempt to access, modify, or enumerate third-party Vercel Blob shares or hosted deployments.

---

## Security Architecture & Known Boundaries

When evaluating findings or deploying this application, please note the intentional design boundaries documented in [README.md](README.md):

1. **Lightweight Share PIN Gate (`api/share.ts`, `project agent/shareClient.ts`):**
   - The optional View & Access PIN is hashed client-side (`SHA-256`) before submission and verified by `/api/share`. It is intended as a lightweight privacy gate inside the web app UI, not full user authentication or brute-force-hardened IAM.
   - When configured with a **Public** Vercel Blob store (`access: 'public'`), `/api/share` blocks unauthenticated app reads, but anyone holding the direct `*.public.blob.vercel-storage.com` object URL can fetch the raw blob file directly. Deployments handling sensitive client data should use a **Private** Vercel Blob store with authenticated proxy routes.
2. **Client-Side Environment Variables (`VITE_*`):**
   - Vite bundles all `VITE_*` variables (`VITE_GEMINI_API_KEY`, `VITE_FIREBASE_*`) into client-side JavaScript. Restrict `VITE_GEMINI_API_KEY` by HTTP referrer in Google AI Studio / Google Cloud Console, and enforce access control in Firebase via Firestore Security Rules.
3. **Local Account Storage (`project agent/storage.ts`):**
   - Without Firebase configured, projects are stored unencrypted in the user's browser `localStorage` under the origin where the app runs.
4. **Client-Side Parsing & Exports (`Design agent/designAgent.ts`, `project agent/exporters.ts`):**
   - Uploaded PDFs/images and JSON imports are processed in the browser; avoid importing untrusted JSON or floor-plan files from unknown sources.
