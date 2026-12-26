/**
 * CytoCount - Optional On-Device Lightweight ML Bokeh Filter (15 -> 16 ReLU -> 1 sigmoid MLP).
 *
 * Weights trained strictly on Kuijpers 2023 hand_annotated_train (46 micrographs, CC BY-NC 4.0) +
 * 4 synthetic wave-optics slides; validated on strictly held-out hand_annotated_val (+5.4 pp F1,
 * -47.7% bokeh FPs) and hek_test (median |err| 58.8% -> 18.6%).
 * Zero external runtime dependencies, <1 ms per slide, bit-for-bit parity with engine/cytocount/refiner.py.
 */

export const BOKEH_MODEL = Object.freeze({"model_version":"bokeh-mlp-v1","threshold":0.4,"mean":[14.168993,1.034776,0.432016,0.959145,-0.225762,0.261322,0.762932,0.917982,0.841041,0.795755,-0.12853,0.229872,0.83419,4.511203,0.88573],"std":[4.949578,0.342355,0.299753,0.066318,0.216695,0.172151,0.459034,0.093168,0.365638,0.223354,0.550879,0.161177,0.196056,2.874594,0.095629],"w1":[[0.158485,0.038842,-0.169895,0.192406,-0.170874,0.113955,-0.007112,-0.21045,0.001299,-0.190229,-0.008874,-0.28953,-0.311917,0.458967,0.344779,0.013663],[0.282247,-0.302043,-0.288036,0.042028,0.100274,-0.133587,-0.248534,0.021699,-0.097121,-0.103426,0.121309,-0.331308,-0.036085,0.113409,0.538571,0.155888],[-0.086594,-0.145993,-0.531036,0.429172,-0.128323,0.071836,0.128961,-0.243021,0.347834,0.211506,0.208547,0.283303,-0.314372,-0.16007,-0.146955,0.172954],[-0.014492,0.130863,0.114255,0.122771,-0.09519,0.004973,-0.006848,0.083788,0.063752,-0.064608,-0.13091,-0.106268,0.119029,-0.211081,0.022049,-0.105147],[0.05794,0.173178,0.153353,-0.080221,0.070834,0.07097,-0.10382,-0.152164,0.415131,-0.035551,-0.213059,-0.268693,0.029694,-0.461063,0.152146,-0.011167],[-0.008501,0.048175,-0.063246,0.136465,-0.134273,0.054742,-0.137537,-0.017043,-0.430186,-0.123494,0.145202,0.036455,0.034765,0.140902,-0.082124,0.074988],[0.069585,-0.189993,0.266784,-0.246589,-0.148851,-0.105005,-0.239959,0.031018,-0.28288,0.096797,0.034895,0.458297,0.029057,-0.123713,0.046253,0.343126],[0.037099,-0.1499,-0.048884,0.156507,0.553471,0.221773,-1.025963,0.577498,0.168329,-0.254999,0.148544,-0.26876,0.46239,-0.263413,0.072047,0.286382],[-0.128483,-0.22014,0.177032,-0.198057,-0.094268,-0.10138,-0.022452,-0.063039,0.046349,0.003728,0.190325,0.333974,-0.113813,0.198932,-0.239539,0.094372],[0.036718,-0.284969,0.072864,-0.049134,0.184251,-0.022703,-0.174133,-0.035522,0.195554,-0.034123,0.236625,-0.051633,-0.206071,-0.112834,-0.004402,0.083704],[-0.047503,-0.061998,-0.097565,0.280689,-0.125323,-0.358966,-0.318256,0.157598,0.058313,0.241756,-0.038105,0.01255,-0.044253,-0.159739,0.022972,0.061047],[-0.001812,-0.623262,0.054354,-0.042069,0.289716,0.123558,-0.357852,0.418845,-0.118227,0.397213,-0.318834,-0.066432,-0.259321,0.12083,-0.03861,0.272848],[0.028636,-0.34494,0.094505,-0.105353,0.261783,0.022547,-0.240957,-0.053026,0.134657,-0.094721,0.33475,-0.05708,-0.176796,-0.019673,-0.048927,0.057479],[0.033592,-0.132694,0.263158,-0.038061,-0.967604,0.262872,0.173358,-0.546193,0.247618,0.179474,-0.097705,0.290917,-0.415259,0.004917,0.017762,-0.039967],[0.131427,0.266774,0.17274,-0.164317,0.216622,-0.111156,-0.202692,-0.03081,-0.334779,-0.094217,-0.074669,-0.072788,0.024319,0.370355,0.278586,0.130024]],"b1":[-0.1746,0.075719,0.527316,-0.198351,-0.038211,0.388979,0.277296,-0.518145,-0.890378,-0.332749,-0.112051,-0.53003,-0.269402,0.489287,-0.2287,-0.112519],"w2":[-0.40257,-0.975688,0.811905,0.714902,-1.269065,0.584303,-1.268111,-0.989486,0.916953,-0.674061,-0.698669,-0.922263,-0.870185,0.916946,-0.780128,-0.621713],"b2":2.446997});

function percentileLinear(sorted, p) {
  const n = sorted.length;
  if (!n) return 0;
  if (n === 1) return sorted[0];
  const idx = (p / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(n - 1, Math.ceil(idx));
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function extractBokehFeatures(cells) {
  const n = cells.length;
  if (!n) return [];
  const diams = new Float64Array(n);
  const radii = new Float64Array(n);
  const ccs = new Float64Array(n);
  const absCcs = new Float64Array(n);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = cells[i];
    diams[i] = Math.max(0, Number(c.diameter_um) || 0);
    radii[i] = Math.max(1, Number(c.radius_px) || 5);
    ccs[i] = Number(c.core_contrast) || 0;
    absCcs[i] = Math.abs(ccs[i]);
    xs[i] = Number(c.x) || 0;
    ys[i] = Number(c.y) || 0;
  }
  const sDiams = Float64Array.from(diams).sort();
  const sRadii = Float64Array.from(radii).sort();
  const sAbsCcs = Float64Array.from(absCcs).sort();
  const medDiam = Math.max(percentileLinear(sDiams, 50), 6.0);
  const medR = Math.max(percentileLinear(sRadii, 50), 2.0);
  const p75Cc = Math.max(percentileLinear(sAbsCcs, 75), 0.05);
  const logN = Math.log1p(n) / 6.0;

  const nnRatios = new Float64Array(n);
  nnRatios.fill(10.0);
  if (n > 1) {
    for (let i = 0; i < n; i++) {
      let best2 = Infinity;
      const xi = xs[i], yi = ys[i];
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const dx = xi - xs[j], dy = yi - ys[j];
        const d2 = dx * dx + dy * dy;
        if (d2 < best2) best2 = d2;
      }
      nnRatios[i] = Math.min(10.0, Math.sqrt(best2) / medR);
    }
  }

  const feats = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = cells[i];
    const cc = Math.max(-1, Math.min(1, ccs[i]));
    const labB = Math.max(-40, Math.min(40, Number(c.lab_b) || 0));
    feats[i] = [
      Math.min(60, diams[i]),
      Math.min(4, diams[i] / medDiam),
      Number(c.circularity ?? 0.85),
      Number(c.solidity ?? 0.9),
      cc,
      Math.min(1, absCcs[i]),
      Math.min(4, absCcs[i] / p75Cc),
      Number(c.confidence ?? 0.75),
      c.is_live ? 1 : 0,
      (Number(c.lab_l ?? 60)) / 100,
      labB / 20,
      Number(c.saturation ?? 0.05),
      Number(c.value ?? 0.6),
      nnRatios[i],
      logN,
    ];
  }
  return feats;
}

export function scoreBokehCells(cells, model = BOKEH_MODEL) {
  const n = cells.length;
  if (!n) return new Float64Array(0);
  const feats = extractBokehFeatures(cells);
  const { mean, std, w1, b1, w2, b2 } = model;
  const dIn = mean.length;
  const dHid = b1.length;
  const probs = new Float64Array(n);
  const hidden = new Float64Array(dHid);
  for (let i = 0; i < n; i++) {
    const f = feats[i];
    for (let h = 0; h < dHid; h++) {
      let sum = b1[h];
      for (let j = 0; j < dIn; j++) {
        sum += ((f[j] - mean[j]) / std[j]) * w1[j][h];
      }
      hidden[h] = sum > 0 ? sum : 0;
    }
    let logit = b2;
    for (let h = 0; h < dHid; h++) logit += hidden[h] * w2[h];
    logit = Math.max(-30, Math.min(30, logit));
    probs[i] = 1 / (1 + Math.exp(-logit));
  }
  return probs;
}

export function filterBokehCells(cells, threshold = BOKEH_MODEL.threshold) {
  if (!Array.isArray(cells) || !cells.length) return { cells: [], rejected: 0 };
  const probs = scoreBokehCells(cells);
  const kept = [];
  let rejected = 0;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.is_manual || probs[i] >= threshold) kept.push(c);
    else rejected++;
  }
  return { cells: kept, rejected };
}
