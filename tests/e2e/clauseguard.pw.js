async (page) => {
  const BASE_URL = 'http://localhost:3000';
  const results = [];
  const record = (name, passed, detail = '') => results.push({ name, passed, detail });
  const externalRequests = [];
  const consoleErrors = [];
  const pageErrors = [];

  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(BASE_URL) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });

  // 1. Initial load + theme check
  await page.goto(BASE_URL + '/', { waitUntil: 'networkidle' });
  await page.waitForSelector('text=ClauseGuard', { timeout: 10000 });
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  record('initial_load_dark_theme', isDark, isDark ? 'html.dark active' : 'html.dark missing');

  // Check for external requests on load (e.g., Google Fonts CDN)
  const uniqueExt = [...new Set(externalRequests)];
  record(
    'no_external_network_calls',
    uniqueExt.length === 0,
    uniqueExt.length === 0 ? '0 external requests' : 'External: ' + uniqueExt.join(', ')
  );

  // 2. Malformed & unsupported upload validation
  await page.getByRole('button', { name: 'Upload Contract' }).click();
  await page.waitForSelector('text=Ingest Contract', { timeout: 5000 });

  // 2a. Unsupported extension (.exe)
  await page.locator('input[type="file"]').setInputFiles({
    name: 'malware.exe',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('MZfake'),
  });
  const extErrText = await page.locator('role=alert').innerText().catch(() => '');
  record('reject_unsupported_extension', /unsupported/i.test(extErrText), extErrText || 'No alert shown');

  // 2b. Short paste text validation
  await page.getByRole('button', { name: 'Paste Text' }).click();
  await page.getByPlaceholder('e.g., Acme SaaS Agreement').fill('Short Paste Test');
  await page.locator('textarea').fill('Too short.');
  await page.getByRole('button', { name: 'Parse & Index Contract' }).click();
  const shortErrText = await page.locator('role=alert').innerText().catch(() => '');
  record('reject_short_paste_text', /40 characters/i.test(shortErrText), shortErrText || 'No alert shown');

  // 2c. Corrupt PDF bytes
  await page.getByRole('button', { name: 'Upload File' }).click();
  await page.getByPlaceholder('e.g., Acme SaaS Agreement').fill('Corrupt PDF Test');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'corrupt.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('NOT_A_REAL_PDF_CORRUPT_HEADER_12345'),
  });
  await page.getByRole('button', { name: 'Parse & Index Contract' }).click();
  await page.waitForSelector('role=alert', { timeout: 10000 }).catch(() => {});
  const corruptErrText = await page.locator('role=alert').innerText().catch(() => '');
  record('reject_corrupt_pdf', corruptErrText.length > 0, corruptErrText || 'Accepted corrupt PDF');

  // 2d. Scanned/blank PDF (valid PDF structure, 0 text layer)
  const blankPdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj',
    'xref', '0 4',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000058 00000 n ',
    '0000000115 00000 n ',
    'trailer << /Size 4 /Root 1 0 R >>',
    'startxref', '190', '%%EOF'
  ].join('\n');
  await page.getByPlaceholder('e.g., Acme SaaS Agreement').fill('Scanned PDF Test');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'scanned.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(blankPdf),
  });
  await page.getByRole('button', { name: 'Parse & Index Contract' }).click();
  await page.waitForSelector('role=alert', { timeout: 10000 }).catch(() => {});
  const scannedErrText = await page.locator('role=alert').innerText().catch(() => '');
  record('reject_scanned_pdf', /scanned|text layer|no extractable|empty|unable/i.test(scannedErrText), scannedErrText || 'Accepted scanned PDF');

  // 3. Valid TXT upload + processing
  const validTxt = [
    'ARTICLE I — LIABILITY AND TERM',
    'Section 1.1 Liability Cap',
    'Provider aggregate liability shall not exceed fees paid in the preceding twelve (12) months.',
    'Section 1.2 Termination for Cause',
    'Either party may terminate upon thirty (30) days written notice following an uncured material breach.',
    'Section 1.3 Governing Law',
    'This Agreement shall be governed by the laws of the State of Delaware.',
  ].join('\n\n');
  await page.getByPlaceholder('e.g., Acme SaaS Agreement').fill('E2E Temp MSA');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'e2e_temp_msa.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(validTxt),
  });
  await page.getByRole('button', { name: 'Parse & Index Contract' }).click();
  await page.waitForSelector('text=Ingest Contract', { state: 'hidden', timeout: 15000 });
  await page.waitForTimeout(300);
  const selectedTitle = await page.locator('select option:checked').first().innerText().catch(() => '');
  record('upload_and_process_txt', selectedTitle.includes('E2E Temp MSA'), 'Active contract: ' + selectedTitle);

  // 4. Delete uploaded contract (confirmation modal)
  const deleteBtn = page.getByRole('button', { name: /Delete E2E Temp MSA/i });
  if (await deleteBtn.isVisible().catch(() => false)) {
    await deleteBtn.click();
    await page.waitForSelector('text=Delete Contract?', { timeout: 5000 });
    await page.getByRole('button', { name: 'Delete Contract', exact: true }).click();
    await page.waitForSelector('text=Delete Contract?', { state: 'hidden', timeout: 8000 });
    await page.waitForTimeout(400);
    const stillSelected = await page.locator('select option:checked').first().innerText().catch(() => '');
    record('delete_contract_with_confirm', !stillSelected.includes('E2E Temp MSA'), 'Active after delete: ' + stillSelected);
  } else {
    record('delete_contract_with_confirm', false, 'Delete button not found for E2E Temp MSA');
  }

  // Wait for sample MSA to load back
  await page.waitForFunction(() => {
    const sel = document.querySelector('select');
    return sel && sel.selectedOptions[0]?.textContent?.includes('CloudForge');
  }, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(400);

  // 5. Refusal state (no agent turns, Queue: refused)
  await page.getByRole('button', { name: 'Test Refusal', exact: true }).click();
  await page.waitForSelector('text=Not enough evidence', { timeout: 15000 });
  const refusalText = await page.locator('body').innerText();
  const hasRefusedQueue = /refused/i.test(refusalText) && /agents were not run/i.test(refusalText);
  record('refusal_gate_blocks_agents', hasRefusedQueue, 'Refusal card & Queue: refused verified');

  // 6. Real streaming query (4-round debate) + Citation Highlighting
  await page.getByRole('button', { name: 'Liability Cap', exact: true }).click();
  await page.waitForSelector('text=Round 4', { timeout: 60000 });
  const bodyAfterDebate = await page.locator('body').innerText();
  const hasRounds = ['Round 1', 'Round 2', 'Round 3', 'Round 4'].every((r) => bodyAfterDebate.includes(r));
  record('streaming_four_round_debate', hasRounds, 'All 4 debate rounds streamed');

  // Click Findings tab and click a citation chip to test citation highlighting
  await page.getByRole('button', { name: /Findings \(\d+\)/i }).click();
  await page.waitForTimeout(300);
  const chip = page.locator('button').filter({ hasText: /SEC-|CL-/ }).first();
  if (await chip.isVisible().catch(() => false)) {
    await chip.click();
    await page.waitForTimeout(350);
    const markCount = await page.locator('mark').count();
    record('citation_highlighting_scroll', markCount > 0, 'Highlighted <mark> count: ' + markCount);
  } else {
    record('citation_highlighting_scroll', false, 'No citation chip visible in Findings tab');
  }

  // 7. Simulated model timeout (SSE error event)
  await page.route('**/api/query/*/stream', async (route) => {
    const body =
      'event: error\n' +
      'data: ' + JSON.stringify({ type: 'error', timestamp: new Date().toISOString(), payload: { message: 'Model timed out after 30s (simulated)' } }) +
      '\n\n';
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body,
    });
  });
  await page.getByRole('button', { name: 'Confidentiality', exact: true }).click();
  await page.waitForTimeout(700);
  const errBody = await page.locator('body').innerText();
  const timeoutHandled = /timed out|timeout/i.test(errBody);
  record('model_timeout_sse_error_handled', timeoutHandled, timeoutHandled ? 'UI displayed timeout message cleanly' : 'No timeout message shown');

  // 8. Simulated network disconnect (route.abort)
  await page.unroute('**/api/query/*/stream');
  await page.route('**/api/query/*/stream', async (route) => {
    await route.abort('failed');
  });
  await page.getByRole('button', { name: 'Termination', exact: true }).click();
  await page.waitForTimeout(700);
  const abortBody = await page.locator('body').innerText();
  const abortHandled = /fail|disconnect|abort|network|error|fetch/i.test(abortBody);
  record('stream_disconnect_handled', abortHandled, abortHandled ? 'UI caught disconnect cleanly' : 'No disconnect message shown');
  await page.unroute('**/api/query/*/stream');

  // 9. Pipeline 3D scene + 2D fallback check
  const pipelineBtn = page.getByRole('button', { name: 'Pipeline', exact: true });
  if (await pipelineBtn.isVisible().catch(() => false)) {
    await pipelineBtn.click();
    await page.waitForSelector('text=Seven-Stage Verification Pipeline', { timeout: 10000 }).catch(() => {});
    const canvasVisible = await page.locator('[data-testid="pipeline-3d-canvas"]').isVisible().catch(() => false);
    record('pipeline_3d_scene_renders', canvasVisible, canvasVisible ? '3D canvas mounted' : '3D canvas not visible');

    // Measure FPS over 1.2s
    const fps = await page.evaluate(() => new Promise((resolve) => {
      let frames = 0;
      const start = performance.now();
      const step = () => {
        frames++;
        const dt = performance.now() - start;
        if (dt >= 1200) resolve(Math.round((frames * 1000) / dt));
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }));
    record('pipeline_fps_measured', fps > 0, fps + ' fps (software WebGL in headless Chromium)');

    // 2D fallback check via reduced-motion (use a second tab so window state stays clean)
    const ctx = page.context();
    const fallbackPage = await ctx.newPage();
    await fallbackPage.emulateMedia({ reducedMotion: 'reduce' });
    await fallbackPage.goto(BASE_URL + '/', { waitUntil: 'networkidle' });
    await fallbackPage.getByRole('button', { name: 'Pipeline', exact: true }).click();
    await fallbackPage.waitForTimeout(600);
    const has2d = await fallbackPage.locator('[data-testid="pipeline-2d-fallback"]').isVisible().catch(() => false);
    await fallbackPage.close();
    record('pipeline_2d_fallback_reduced_motion', has2d, has2d ? '2D fallback visible under reduced-motion' : '2D fallback not detected');
  } else {
    record('pipeline_3d_scene_renders', false, 'Pipeline tab not mounted yet');
    record('pipeline_2d_fallback_reduced_motion', false, 'Pipeline tab not mounted yet');
  }

  // Filter out console errors caused by intentional corrupt/scanned PDF or route.abort tests
  const unexpectedConsoleErrors = consoleErrors.filter(
    (e) => !/ERR_FAILED|Failed to fetch|status of 422|status of 400|status of 500|Failed to load resource/i.test(e)
  );
  record(
    'zero_unexpected_console_errors',
    unexpectedConsoleErrors.length === 0 && pageErrors.length === 0,
    unexpectedConsoleErrors.concat(pageErrors).join(' | ') || '0 unexpected errors (' + consoleErrors.length + ' expected from negative tests)'
  );

  // Return compact single-line summary inside playwright-cli output
  const passedCount = results.filter((r) => r.passed).length;
  const report = {
    summary: passedCount + '/' + results.length + ' passed',
    results,
  };
  await page.evaluate((rep) => {
    window.__e2eResults = rep;
  }, report);
  return report;
}
