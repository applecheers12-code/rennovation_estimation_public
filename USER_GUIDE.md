# Renovation Estimation Agent — 1-Page Quick Start Guide

Estimate UK house renovations from floor plans or manual room dimensions, build a custom Specification and Bill of Quantities (BoQ), export spreadsheets/PDFs, and collaborate online with PIN-protected version links.

---

## Step 1 — Sign In & Create a Project
1. Open the app and sign in (in **Local account** mode, projects are saved automatically in your current browser under the email you enter — keep the same email and site URL to reopen them later).
2. In the **Projects** tab, enter the **Property address**.
3. Choose your starting mode:
   - **Detailed (floor plans):** Upload Ground Floor (`GF`) and First Floor (`1F`) plans (**Vector PDF / JPG / PNG**), click **`+ Add floor`** for Lofts/Basements if needed, and click **`Create project & continue`** (rooms are auto-extracted with a live progress bar). Or skip uploads and type rooms manually.
   - **Quick estimate (£/m²):** Enter **Total floor area (m²)**, choose **Light refurbishment (£900/m²)**, **Mid-range renovation (£1,250/m²)**, or **High specification (£2,000/m²)**, then click **`Create project & continue`**.

---

## Step 2 — Review Room Dimensions (`1 · Measurement`)
- Review extracted rooms (`Length`, `Width`, `Height`, `Doors`, `Windows`) side-by-side with your uploaded floor plan.
- Any missing or flagged dimensions are highlighted so you can fill or adjust them directly; floor area, net wall area, and external perimeter update automatically.
- Click the **`Continue`** button to advance to Specification.

---

## Step 3 — Select Scope & Finishes (`2 · Specification`)
- All items start **unticked** by default so you only price what is actually in scope.
- Check whole-house items (strip-out, skip hire, rewire, boiler, gutters, partitions) and room-by-room items (flooring, wall finishes, kitchen worktops, bathroom fixtures, radiators, internal doors).
- Adjust any unit cost directly in Specification or customize preset rates globally in the **Library** tab.

---

## Step 4 — Edit Prices, Export & Share (`3 · Bill of Quantities` & `4 · Material Schedule`)
- **Inline edits:** Edit any quantity, material/labour rate, or add custom lines; click **`Save changes`** to reverse-sync back to Specification, or **`Sync from Specification`** to reset manual overrides.
- **Contingency & VAT:** Adjust the **Contingency %** (default `10%`) and toggle **Add VAT (20%)** at the bottom summary card.
- **Export reports:** Click **`Download XLSX`**, **`Download CSV`**, or **`Download PDF`** in BoQ or **`4 · Material Schedule`** (for material-only vs. labour totals).

---

## Step 5 — Collaborate Online (`Save V1 & Share`)
1. On **Bill of Quantities**, click **`🔗 Save V1 & Share`** (or **`💾 Save V2 & Share`** on updates).
2. Enter **Your name** (saved on each version), an optional **Version note**, choose **Editable** or **View-only**, and optionally set a **View & Access PIN**.
3. Share the generated link:
   - **Always-latest link (`?share=...`):** Opens the newest saved version automatically.
   - **Pinned snapshot link (`?share=...&v=N`):** Opens a locked historical version (`V1`, `V2`, `V3`…).
4. **How 2 users stay in sync:**
   - Collaborators enter the **PIN** in a pop-up before seeing plans or costs, make edits, enter their name, and click **`Save as V{N} & Share`**.
   - When the original owner later reopens the project from their **Projects** tab, the app checks Vercel Blob and auto-syncs newer cloud versions (or lets them resolve conflicts safely).

> **Tip:** In normal mode, every change auto-saves in your browser immediately. When editing inside a shared `?share=...` link, always click **Save** or **Save as V{N} & Share** before closing the tab.
