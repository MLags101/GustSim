import { expect, test, type Page } from '@playwright/test';

async function canvasHasPixels(page: Page) {
  // A rendered model compresses far worse than an empty background, so the PNG size of the
  // canvas is a robust non-blank check (WebGL buffers cannot be read back after compositing).
  const canvas = page.locator('canvas').first();
  if (!(await canvas.count())) return false;
  const image = await canvas.screenshot();
  return image.length > 12000;
}

test('dashboard lists simulations with evidence and filters', async ({ page }) => {
  await page.goto('/#/');
  await expect(page.getByRole('heading', { name: 'Simulations' })).toBeVisible();
  await expect(page.getByText('Exp: Pending').first()).toBeVisible();
  await page.getByLabel('Search simulations').fill('25 m/s');
  await expect(page.getByRole('row')).toHaveCount(2);
});

test('results: flow, forces, insights, downloads', async ({ page, request }) => {
  const simulations = await (await request.get('/api/simulations')).json();
  const done = simulations.find((s: any) => s.status === 'completed');
  test.skip(!done, 'needs a completed simulation (scripts/ui_fixture_data.py)');
  await page.goto(`/#/simulations/${done.id}/flow`);
  await expect(page.getByText('Experimental validation').first()).toBeVisible();
  await expect(page.getByText('Pressure (Cp)').last()).toBeVisible();
  await expect.poll(() => canvasHasPixels(page), { timeout: 15000 }).toBe(true);
  // Hover probe: the GPU pick must return a value, a position and the part under the cursor.
  const box = (await page.locator('canvas').first().boundingBox())!;
  await expect.poll(async () => {
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5, { steps: 3 });
    return page.getByText(/^\(.+\) m$/).count();
  }, { timeout: 15000 }).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Video', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Make the video' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Forces' }).click();
  await expect(page.getByText('Drag coefficient in context')).toBeVisible();
  // A click on the model selects the part under it.
  const chosen = page.getByRole('list', { name: 'Parts' }).locator('[aria-pressed=true]');
  await expect(async () => {
    // A second click would let go of the part again.
    if (!(await chosen.count())) await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.5);
    await expect(chosen).toHaveCount(1, { timeout: 2000 });
  }).toPass({ timeout: 20000 });
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByText('Whole model')).toBeVisible();
  await page.getByRole('tab', { name: /Insights/ }).click();
  await expect(page.getByText('Flow insights')).toBeVisible();
  await page.getByRole('tab', { name: 'Report & downloads' }).click();
  await expect(page.getByText('PDF report')).toBeVisible();
});

test('shared report opens offline from a single file', async ({ browser, request }, testInfo) => {
  const simulations = await (await request.get('/api/simulations')).json();
  const done = simulations.find((s: any) => s.status === 'completed' && s.results_run_id);
  test.skip(!done, 'needs a completed simulation (scripts/ui_fixture_data.py)');
  const exported = await request.get(`/api/runs/${done.results_run_id}/export/share`);
  expect(exported.status()).toBe(200);
  const file = testInfo.outputPath('shared-report.html');
  const { writeFile } = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  await writeFile(file, await exported.body());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const requests: string[] = [];
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (/^(file|data|blob):/.test(url)) return route.continue();
    requests.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(pathToFileURL(file).href);
  await expect(page.getByText('Shared report · read-only · works offline')).toBeVisible();
  await expect(page.getByText('Experimental validation').first()).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Report & downloads' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Duplicate/ })).toHaveCount(0);
  await expect.poll(() => canvasHasPixels(page), { timeout: 20000 }).toBe(true);
  await page.getByRole('tab', { name: 'Forces' }).click();
  await expect(page.getByText('Drag coefficient in context')).toBeVisible();
  expect(requests, 'the shared report must not touch the network').toEqual([]);
  await context.close();
});

test('new simulation from a sample opens the setup with checks', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'New simulation' }).first().click();
  await page.getByRole('radio', { name: /Samples/ }).click();
  await page.getByRole('button', { name: /streamlined/i }).click();
  await expect(page.getByRole('heading', { name: 'Model' })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('Closed surface', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Accuracy' })).toBeVisible();
  // Launch stays disabled until the inferred setup is confirmed.
  await expect(page.getByRole('button', { name: 'Launch simulation' })).toBeDisabled({ timeout: 20000 });
  // The confirmation opens once the checks describe the setup on screen.
  await expect(page.getByRole('checkbox', { name: /I checked the model size/ })).toBeEnabled({ timeout: 20000 });
  await page.getByText('I checked the model size').click();
  await expect.poll(() => canvasHasPixels(page), { timeout: 15000 }).toBe(true);
  const acknowledge = page.getByText(/I read the items marked/);
  if (await acknowledge.count()) {
    await expect(page.getByRole('checkbox', { name: /I read the items marked/ })).toBeEnabled({ timeout: 20000 });
    await acknowledge.click();
  }
  await expect(page.getByRole('button', { name: 'Launch simulation' })).toBeEnabled({ timeout: 20000 });
  await page.getByRole('button', { name: 'Launch simulation' }).click();
  await expect(page).toHaveURL(/#\/simulations\//, { timeout: 20000 });
  await expect(page.getByText('Queued').first()).toBeVisible();
  await expect(page.getByText('Waiting for the compute worker')).toBeVisible();
});

test('setup elements: ground, ride height and a fitted radiator', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'New simulation' }).first().click();
  await page.getByRole('radio', { name: /Samples/ }).click();
  await page.getByRole('button', { name: /streamlined/i }).click();
  await expect(page.getByRole('heading', { name: 'Model' })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('spinbutton', { name: /Ride height/ })).toHaveCount(0);
  // On ground starts with a moving ground; a fixed one is a choice of motion.
  await page.getByRole('radio', { name: 'On ground', exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Moving ground' })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: /Ride height/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Detect wheels' })).toBeEnabled();
  await page.getByRole('region', { name: 'Radiators (porous zones)' }).getByRole('button', { name: 'Add' }).click();
  await expect(page.getByText(/Fitted Darcy–Forchheimer: d = /)).toBeVisible({ timeout: 10000 });
  // The radiator can be dragged in the 3D view, and the numbers follow.
  const height = page.getByRole('spinbutton', { name: /^Centre · .+ Z$/ }), before = Number(await height.inputValue());
  await page.getByRole('button', { name: 'Move in 3D: radiator1' }).click();
  const arrow = page.locator('[data-handle=move2] line').last();
  await expect(arrow).toBeAttached();
  const [x, y] = await arrow.evaluate((el: SVGLineElement) => { const box = el.ownerSVGElement!.getBoundingClientRect(), mid = (a: string, b: string) => (Number(el.getAttribute(a)) + Number(el.getAttribute(b))) / 2; return [box.x + mid('x1', 'x2'), box.y + mid('y1', 'y2')]; });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 40, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Number(await height.inputValue())).toBeGreaterThan(before);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => Number(await height.inputValue())).toBe(before);
  await page.keyboard.press('Escape');
  await expect(arrow).toHaveCount(0);
  await expect(page.getByText('Building the setup')).toHaveCount(0, { timeout: 20000 });
  await expect(page.getByText(/ M cells/).first()).toBeVisible({ timeout: 20000 });
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/setup-elements.png`, fullPage: true });
});

test('theme preference persists', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'Theme' }).click();
  await page.getByRole('menuitem', { name: /dark/i }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

/** A 200 mm box without its top, as ASCII STL. */
function openBox() {
  const v = [[0, 0, 0], [200, 0, 0], [200, 200, 0], [0, 200, 0], [0, 0, 200], [200, 0, 200], [200, 200, 200], [0, 200, 200]];
  const quads = [[0, 3, 2, 1], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
  const facets = quads.flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]]).map((t) => `facet normal 0 0 0\nouter loop\n${t.map((i) => `vertex ${v[i].join(' ')}`).join('\n')}\nendloop\nendfacet`);
  return Buffer.from(`solid box\n${facets.join('\n')}\nendsolid box\n`);
}

test('an open model is imported, its opening found and capped', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'New simulation' }).first().click();
  await page.locator('input[type=file]').setInputFiles({ name: 'open-box.stl', mimeType: 'model/stl', buffer: openBox() });
  await page.getByRole('dialog').getByRole('button', { name: 'Open', exact: true }).click();
  const openings = page.getByRole('region', { name: 'Openings', exact: true });
  await expect(openings.getByRole('listitem')).toHaveCount(1, { timeout: 20000 });
  await expect(openings).toContainText('200 mm wide');
  // Leaving it open is a choice, not the default.
  await expect(page.getByText('How should the openings be handled?')).toBeVisible();
  await openings.getByRole('button', { name: /200 mm wide/ }).click();
  await expect(page.getByText('200 mm opening')).toBeVisible();
  await openings.getByRole('checkbox').check();
  await openings.getByRole('button', { name: /Cap selected openings/ }).click();
  const comparison = page.getByRole('region', { name: 'Before and after' });
  await expect(comparison).toContainText('The surface is closed', { timeout: 30000 });
  await expect(comparison).toContainText('Capped 1 opening.');
  await comparison.getByRole('button', { name: 'Use this revision' }).click();
  await expect(page.getByText('Closed surface', { exact: true })).toBeVisible();
  await expect(openings).toHaveCount(0);
});
