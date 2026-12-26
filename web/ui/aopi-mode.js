/**
 * CytoCount - AO/PI Dual-Fluorescence UI Presenter (pure ES module, zero dependencies).
 *
 * Formats Acridine Orange (green, all nucleated) / Propidium Iodide (red, dead nucleated)
 * readouts so RBC-contaminated PBMCs report exact nucleated concentration and viability.
 */

export function formatAopiCardHTML(aopi, fmtConc) {
  if (!aopi || !aopi.enabled) return "";
  const viabText =
    aopi.viability_percent !== null && aopi.viability_percent !== undefined
      ? `${aopi.viability_percent.toFixed(1)}%`
      : "n/a";
  const ciText =
    aopi.viability_ci95_low !== null && aopi.viability_ci95_high !== null
      ? ` (${Math.round(aopi.viability_ci95_low)}-${Math.round(aopi.viability_ci95_high)}%)`
      : "";
  const nucConc = aopi.nucleated_concentration_per_ml > 0 ? fmtConc(aopi.nucleated_concentration_per_ml) : "--";
  const liveConc = aopi.live_nucleated_concentration_per_ml > 0 ? fmtConc(aopi.live_nucleated_concentration_per_ml) : "--";

  return `
    <div class="aopi-summary-card" id="aopiSummaryCard">
      <div class="aopi-head">
        <span class="aopi-pill">AO/PI Nucleated Viability</span>
        <span class="mono aopi-viab" id="aopiViabVal">${viabText}<span class="muted">${ciText}</span></span>
      </div>
      <div class="kv-list aopi-kv">
        <div class="kv-row"><span>Live nucleated (AO+ PI-)</span><span class="mono" id="aopiLiveCount">${aopi.live_nucleated}</span></div>
        <div class="kv-row"><span>Dead nucleated (PI+)</span><span class="mono" id="aopiDeadCount">${aopi.dead_nucleated}</span></div>
        <div class="kv-row"><span>Total nucleated</span><span class="mono" id="aopiTotalCount">${aopi.total_nucleated}</span></div>
        <div class="kv-row"><span>Anucleate RBCs / debris ignored</span><span class="mono" id="aopiIgnoredCount">${aopi.rbc_or_unlabeled_ignored}</span></div>
        <div class="kv-row"><span>Nucleated conc.</span><span class="mono" id="aopiNucConc">${nucConc}</span></div>
        <div class="kv-row"><span>Viable nucleated conc.</span><span class="mono" id="aopiLiveConc">${liveConc}</span></div>
      </div>
      <p class="hint-text">PI+ cells count as dead even when PI FRET-quenches AO. AO- PI- RBCs and platelets are excluded from nucleated concentration and 10x / seeding recipes.</p>
    </div>
  `;
}
