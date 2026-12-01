import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { expect, test, type Download, type Page } from '@playwright/test';
import { openPrintTrail, startPrintTrailFixture, trailName } from './print-trail-fixture';

test.use({
    viewport: { width: 1600, height: 1400 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    launchOptions: { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
});
test.describe.configure({ timeout: 75_000 });

let fixture: Awaited<ReturnType<typeof startPrintTrailFixture>>;
test.beforeAll(async () => { fixture = await startPrintTrailFixture(); });
test.afterAll(async () => { await fixture?.close(); });

const paperSize = (page: Page) => page.locator('.print-details select:has(option[value="a4"])');
const orientation = (page: Page) => page.locator('.print-details select:has(option[value="portrait"])');
const printButton = (page: Page) => page.locator('.print-details button');
const frame = (page: Page) => page.evaluate(() => window.printFixture.snapshot());
type Frame = Awaited<ReturnType<typeof frame>>;
const mapAction = { timeout: 5000 };

async function waitForOrientation(page: Page, landscape: boolean) {
    await page.waitForFunction(landscape => {
        const map = window.printTrailMap!;
        const { clientWidth: width, clientHeight: height } = map.getCanvas();
        const container = map.getContainer();
        return (landscape ? width > height : width < height) && !map.isMoving() &&
            width === container.clientWidth && height === container.clientHeight;
    }, landscape, mapAction);
}

async function pitchWithKeyboard(page: Page) {
    await page.locator('.maplibregl-canvas').focus();
    for (const pitch of [10, 20]) {
        await page.keyboard.press('Shift+ArrowUp');
        await page.waitForFunction(pitch => {
            const map = window.printTrailMap!;
            return Math.abs(map.getPitch() - pitch) < 0.01 && !map.isMoving();
        }, pitch, mapAction);
    }
}

async function chooseCamera(page: Page) {
    const { camera: start } = await frame(page);
    await pitchWithKeyboard(page);
    await page.keyboard.press('-');
    await page.waitForFunction(zoom => {
        const map = window.printTrailMap!;
        return map.getZoom() < zoom && !map.isMoving();
    }, start.zoom, mapAction);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(longitude => {
        const map = window.printTrailMap!;
        return map.getCenter().lng > longitude && !map.isMoving();
    }, start.center[0], mapAction);
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForFunction(bearing => {
        const map = window.printTrailMap!;
        return map.getBearing() !== bearing && !map.isMoving();
    }, start.bearing, mapAction);
    const { camera } = await frame(page);
    expect(camera.pitch).toBeCloseTo(20);
    return camera;
}

async function expectPortraitPdf(download: Download, captures: Frame[]) {
    expect(download.suggestedFilename()).toBe(`${trailName}.pdf`);
    const bytes = await readFile(await download.path());
    const pdf = bytes.toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    const pageBox = pdf.match(/^\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]$/m);
    if (!pageBox) throw new Error('Missing page dimensions in downloaded PDF');
    const [paperWidth, paperHeight] = pageBox.slice(1).map(Number);
    expect([paperWidth, paperHeight].map(pt => Math.round(pt * 25.4 / 72))).toEqual([210, 297]);
    const mapPlacement = pdf.match(/^([\d.]+) 0 0 ([\d.]+) ([-\d.]+) ([-\d.]+) cm\n\/I0 Do$/m);
    if (!mapPlacement) throw new Error('The PDF does not paint its map image');
    const [mapWidth, mapHeight, left, bottom] = mapPlacement.slice(1).map(Number);
    expect(mapWidth).toBeGreaterThan(0);
    expect(mapHeight).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
    expect(bottom).toBeGreaterThan(0);
    expect(left + mapWidth).toBeLessThan(paperWidth);
    expect(bottom + mapHeight).toBeLessThan(paperHeight);

    // Inspect the actual painted map, not just the presence of a download.
    const imageId = pdf.match(/^\/I0 (\d+ 0) R$/m)?.[1];
    expect(imageId).toBeDefined();
    const image = new RegExp(`^${imageId} obj\\n<<\\n([\\s\\S]+?)\\n>>\\nstream\\n`, 'm').exec(pdf);
    if (!image) throw new Error('Missing map image stream in downloaded PDF');
    const width = Number(image[1].match(/^\/Width (\d+)$/m)?.[1]);
    const height = Number(image[1].match(/^\/Height (\d+)$/m)?.[1]);
    const capture = captures.find(({ bitmap }) => bitmap.width === width && bitmap.height === height);
    if (!capture) throw new Error(`No ${width}×${height} capture for the embedded map image`);
    const length = Number(image[1].match(/^\/Length (\d+)$/m)?.[1]);
    expect(image[1]).toContain('/Subtype /Image');
    expect(image[1]).toContain('/ColorSpace /DeviceRGB');
    // jsPDF's FAST PNG path uses Flate + the PNG Sub predictor (one filter
    // byte per row, then RGB deltas against the previous pixel in that row).
    expect(image[1]).toContain('/Filter /FlateDecode');
    expect(image[1]).toContain('/Predictor 11');
    const start = image.index + image[0].length;
    const raster = inflateSync(bytes.subarray(start, start + length));
    const stride = 1 + width * 3;
    expect(raster.length).toBe(stride * height);
    for (let row = 0; row < raster.length; row += stride) {
        if (raster[row] !== 1) throw new Error('Expected PNG Sub filter on the map image');
        for (let i = row + 4; i < row + stride; i++) raster[i] += raster[i - 3];
    }
    const { projected } = capture;
    for (const point of [projected[0], projected[Math.floor(projected.length / 2)], projected.at(-1)!]) {
        const centerX = Math.round(point.x * width / capture.size.width);
        const centerY = Math.round(point.y * height / capture.size.height);
        let hasTrailPixel = false;
        for (let y = Math.max(0, centerY - 5); y <= Math.min(height - 1, centerY + 5); y++) {
            for (let x = Math.max(0, centerX - 5); x <= Math.min(width - 1, centerX + 5); x++) {
                const i = y * stride + 1 + 3 * x;
                // The blue track is distinct from the neutral basemap and grid.
                hasTrailPixel ||= raster[i + 2] > Math.max(raster[i], raster[i + 1]) + 60;
            }
        }
        expect(hasTrailPixel, `trail near PDF map pixel (${centerX}, ${centerY})`).toBe(true);
    }
}

test('fits the entire pitched A4 landscape trail in portrait and immediately exports the refitted map', async ({ page }) => {
    await openPrintTrail(page, fixture.origin);
    await expect(paperSize(page)).toHaveValue('a4');
    await orientation(page).selectOption('landscape');
    await waitForOrientation(page, true);
    await pitchWithKeyboard(page);
    const landscape = await frame(page);
    expect(landscape.margin, 'the pitched landscape preview starts with every point visible').toBeGreaterThan(0);

    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 12_000 }),
        orientation(page).evaluate((select: HTMLSelectElement) => {
            select.value = 'portrait';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            // Do not give Svelte a tick or MapLibre a frame between changing
            // the option and requesting the PDF.
            document.querySelector<HTMLButtonElement>('.print-details button')!.click();
        }),
    ]);
    await expect(orientation(page)).toHaveValue('portrait');
    await expect(page.locator('#description-checkbox')).toBeEnabled();
    await waitForOrientation(page, false);
    const portrait = await frame(page);
    expect(portrait.margin, 'every GPX point has padding after the portrait refit').toBeGreaterThanOrEqual(15);
    expect(portrait.camera.pitch).toBe(0);
    const captures = await page.evaluate(() => window.printFixture.captures);
    const { camera, size } = portrait;
    for (const capture of captures) expect(capture).toMatchObject({ camera, size });
    await expectPortraitPdf(download, captures);
});

test('keeps keyboard focus and the chosen camera while exporting only once', async ({ page }) => {
    await openPrintTrail(page, fixture.origin);
    const chosen = await chooseCamera(page);
    const button = printButton(page);
    await expect(button).toHaveAccessibleName('Print!');

    // A real MapLibre source awaiting local tiles keeps export pending for
    // its bounded wait, long enough to inspect focus and activate again.
    const tiles = `${fixture.origin}/fixture-pending-tiles/`;
    await page.route(`${tiles}**`, () => {});
    await Promise.all([
        page.waitForRequest(request => request.url().startsWith(tiles), mapAction),
        page.evaluate(tiles => {
            const map = window.printTrailMap!;
            map.addSource('pending', { type: 'raster', tiles: [`${tiles}{z}/{x}/{y}.png`], tileSize: 256 });
            map.addLayer({ id: 'pending', type: 'raster', source: 'pending' }, 'fixture-background');
        }, tiles),
    ]);

    await page.locator('#waypoints-checkbox').focus();
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await button.evaluate(element => element.addEventListener('click', event => {
        if (event.isTrusted) window.printFixture.trustedClicks++;
    }));
    const printErrors: string[] = [];
    page.on('pageerror', error => printErrors.push(error.message));
    page.on('console', message => {
        if (message.type() === 'error' && /\/print\/(?:\+|%2B)page\.svelte(?:[?#]|$)/i.test(message.location().url)) {
            printErrors.push(message.text());
        }
    });
    const downloadPromise = page.waitForEvent('download', { timeout: 12_000 });
    // The pending-state assertions can fail before we get to await the PDF.
    void downloadPromise.catch(() => {});
    await page.keyboard.press('Enter');
    await expect(orientation(page)).toBeDisabled();
    // Chromium can keep focus on a newly disabled element until the next paint.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect.soft(button).toBeFocused({ timeout: 250 });
    await expect.soft(button).toHaveAccessibleName('Print!', { timeout: 250 });
    await expect(button).toHaveAttribute('aria-busy', 'true', { timeout: 500 });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAttribute('type', 'button');
    await expect(button).toHaveJSProperty('disabled', false);

    // Playwright locator clicks are suppressed by aria-disabled. Real keyboard
    // input reaches the focused native button and exercises the app's guard.
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.printFixture.trustedClicks)).toBe(2);
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => {
        const map = window.printTrailMap!;
        map.removeLayer('pending');
        map.removeSource('pending');
    });
    const download = await downloadPromise;
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('aria-busy', 'false');
    await expect(button).toHaveAttribute('aria-disabled', 'false');
    await expect(button).toBeFocused();
    await expect(button).toHaveAccessibleName('Print!');

    // A second accepted click would finish no later than the bounded map wait.
    await expect(page.waitForEvent('download', { timeout: 2500 })).rejects.toThrow(/Timeout/);
    const captures = await page.evaluate(() => window.printFixture.captures);
    expect(captures, 'exactly one preview encoding and one high-resolution encoding').toHaveLength(2);
    expect(captures[1].bitmap.width).toBeGreaterThan(captures[0].bitmap.width);
    expect(printErrors).toEqual([]);
    for (const capture of captures) expect(capture.camera).toEqual(chosen);
    expect((await frame(page)).camera).toEqual(chosen);
    await expectPortraitPdf(download, captures);
});

async function expectPrintDownload(page: Page, path: string, ppi: number, hasProfile = false) {
    const button = printButton(page);
    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 12_000 }),
        button.click(),
    ]);
    expect(download.suggestedFilename()).toBe(`${trailName}.pdf`);
    await download.saveAs(path);
    const pdf = await readFile(path, 'latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect([...pdf.matchAll(/^<<\/Type \/Page$/gm)]).toHaveLength(1);
    const images = [...pdf.matchAll(/^([\d.]+) 0 0 ([\d.]+) [-\d.]+ [-\d.]+ cm\n\/I(\d+) Do$/gm)];
    // The profile, if shown, is drawn between the QR code and the logo.
    expect(images.map(image => image[3])).toEqual(hasProfile ? ['0', '1', '2', '3'] : ['0', '1', '2']);
    expect(Number(images[1][1]) * 25.4 / 72).toBeCloseTo(24);
    expect(Number(images.at(-1)![1]) * 25.4 / 72).toBeCloseTo(32);
    const mapId = pdf.match(/^\/I0 (\d+ 0) R$/m)?.[1];
    const mapPixels = pdf.match(new RegExp(`^${mapId} obj\\n<<\\n/Type /XObject\\n/Subtype /Image\\n/Width (\\d+)$`, 'm'));
    expect(mapPixels, 'the painted map is embedded in the PDF').not.toBeNull();
    expect(Math.round(Number(mapPixels![1]) * 72 / Number(images[0][1]))).toBe(ppi);
    await expect(page.locator('#print-map-last-export')).toHaveText(`Map in last export: ${ppi} ppi`);
    await expect(button).toHaveAttribute('aria-busy', 'false');
    await expect(button).toBeEnabled();
    await expect(page.getByText('Error printing map', { exact: true })).toBeHidden();
}

test('resizes the no-GPX print preview without moving the camera and exports without a profile', async ({ page }, testInfo) => {
    await openPrintTrail(page, fixture.origin, false);
    const chosen = await chooseCamera(page);
    await orientation(page).selectOption('landscape');
    await waitForOrientation(page, true);
    const preview = await frame(page);
    expect(preview.camera).toEqual(chosen);

    const profile = page.locator('#elevation-profile');
    await expect(profile).toHaveCSS('display', 'none');
    await expect(page.locator('#ruler text').first()).toBeAttached();
    await expect.poll(() => page.locator('#qrcode').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await page.evaluate(async () => {
        const logo = new Image();
        logo.src = '/imgs/logo_text_dark.png';
        await logo.decode();
    });

    const downloads: Download[] = [];
    page.on('download', download => downloads.push(download));
    await expectPrintDownload(page, testInfo.outputPath('no-gpx.pdf'), 300);
    expect(downloads).toHaveLength(1);
    await expect(profile).toHaveCSS('display', 'none');
    expect(await frame(page)).toEqual(preview);
});

test('omits a GPX profile only while hidden with the map control', async ({ page }, testInfo) => {
    await openPrintTrail(page, fixture.origin);
    const profile = page.locator('#elevation-profile');
    const chart = profile.locator('canvas');
    const toggle = page.locator('#paper button:has(.fa-chart-line)');
    await expect(chart).toBeVisible();
    await toggle.click();
    await expect(profile).toHaveCSS('display', 'none');
    await page.locator('#print-map-resolution').selectOption('compact');
    await waitForOrientation(page, false);
    const hiddenPreview = await frame(page);
    const downloads: Download[] = [];
    page.on('download', download => downloads.push(download));

    await expectPrintDownload(page, testInfo.outputPath('hidden-profile.pdf'), 150);
    expect(downloads).toHaveLength(1);
    await expect(profile).toHaveCSS('display', 'none');
    expect(await frame(page)).toEqual(hiddenPreview);

    await toggle.click();
    await expect(chart).toBeVisible();
    await waitForOrientation(page, false);
    const shownPreview = await frame(page);
    await expectPrintDownload(page, testInfo.outputPath('shown-profile.pdf'), 150, true);
    expect(downloads).toHaveLength(2);
    await expect(chart).toBeVisible();
    expect(await frame(page)).toEqual(shownPreview);
});

test('fails export when the shown elevation profile has invalid dimensions', async ({ page }) => {
    await openPrintTrail(page, fixture.origin);
    const profile = page.locator('#elevation-profile');
    const chart = profile.locator('canvas');
    await expect(chart).toBeVisible();
    // Make the chart box invalid without hiding the profile via the map control.
    await chart.evaluate(canvas => { canvas.style.setProperty('width', '0px', 'important'); });
    await expect.poll(() => chart.evaluate(canvas => canvas.getBoundingClientRect().width)).toBe(0);
    await expect(profile).not.toHaveCSS('display', 'none');

    const button = printButton(page);
    const downloads: Download[] = [];
    page.on('download', download => downloads.push(download));
    await Promise.all([
        page.waitForEvent('console', {
            predicate: message => message.type() === 'error' &&
                message.text().includes('Unable to render elevation profile at print resolution'),
            timeout: 12_000,
        }),
        button.click(),
    ]);
    await expect(page.getByText('Error printing map', { exact: true })).toBeVisible();
    await expect(button).toHaveAttribute('aria-busy', 'false');
    await expect(button).toBeEnabled();
    await expect(orientation(page)).toBeEnabled();
    await expect(page.locator('#print-map-last-export')).toBeEmpty();
    expect(downloads).toHaveLength(0);
});
