const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const site = process.argv[2];

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') {
    browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  }

  const browser = await chromium.launch(browserOptions);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden'
    });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));

  try {
    await page.goto(site);
    await page.locator('.auth').waitFor();
    await page.waitForFunction(() => window.turingDimensionUI?.version === '1.2.1');

    assert.equal(
      await page.evaluate(() => document.body.dataset.pageHidden),
      'true',
      'Initial hidden state must be reflected on body before CSS animations advance'
    );
    assert.equal(
      await page.locator('.dimension-atom').evaluate(svg => svg.animationsPaused()),
      true,
      'SVG atom animation must be paused when the page starts hidden'
    );

    const cssAnimations = await page.locator('.dimension-scene *').evaluateAll(nodes =>
      nodes.map(node => {
        const style = getComputedStyle(node);
        return {
          className: typeof node.className === 'string' ? node.className : node.className.baseVal,
          animationName: style.animationName,
          playState: style.animationPlayState
        };
      }).filter(item => item.animationName !== 'none')
    );

    assert(cssAnimations.length >= 10, 'Expected the animated visual scene to expose its CSS animations');
    assert(
      cssAnimations.every(item => item.playState.split(',').every(state => state.trim() === 'paused')),
      'Every CSS animation must start paused while hidden: ' +
        JSON.stringify(cssAnimations.filter(item => item.playState !== 'paused'))
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
