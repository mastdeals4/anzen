export async function loadJsPdf() {
  const mod = await import('jspdf');
  return mod.default ?? mod.jsPDF;
}

export async function loadPdfCaptureLibs() {
  const [jsPdfMod, html2canvasMod] = await Promise.all([
    import('jspdf'),
    import('html2canvas'),
  ]);
  return {
    jsPDF: jsPdfMod.default ?? jsPdfMod.jsPDF,
    html2canvas: html2canvasMod.default,
  };
}
