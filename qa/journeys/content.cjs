// FAQ page and its structured data; the six scheduled posts with the server and browser clock 60 days ahead.
const { CONFIGS, context, open, shoot, check, step, main, text } = require('../lib.cjs');
const L2 = require('../lib.cjs');
const POSTS = ['sticky-note-checkout-is-a-theft-blind-spot', 'handwritten-price-tags-cause-checkout-disputes', 'whats-included-shouldnt-be-a-guessing-game', 'why-buyers-blacklist-sales-pricing-transparency', 'the-list-at-the-door-is-costing-you-buyers', 'what-a-free-sale-finder-app-actually-gives-you'];
const flat = (s) => s.replace(/\s+/g, ' ').trim();
main(async () => {
  for (const [view, theme] of CONFIGS) {
    const ctx = await context(view, theme);
    await step('6-faq', `FAQ ${view} ${theme}`, async () => {
      const page = await open(ctx, '/faq');
      const shot = await shoot(page, `faq-${view}-${theme}`);
      const ld = await page.evaluate(() => [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => { try { return JSON.parse(s.textContent); } catch (e) { return { bad: e.message }; } }));
      const faq = ld.find((d) => d['@type'] === 'FAQPage');
      const qs = faq?.mainEntity || [];
      check('6-faq', `FAQ page has valid FAQPage data ${view} ${theme}`, qs.length === 10 && !ld.some((d) => d.bad), `${qs.length} questions`, shot);
      check('6-faq', 'no placeholder answers', qs.length > 0 && qs.every((q) => q.acceptedAnswer.text.length > 40 && !/See full answer/.test(q.acceptedAnswer.text)), qs.map((q) => `${q.name}: ${q.acceptedAnswer.text.slice(0, 70)}`).join('\n'));
      if (view === 'desk' && theme === 'light') {
        // Open every answer on both tabs and compare what the page shows with the structured data.
        let shown = '';
        const tabs = page.locator('main button, button').filter({ hasText: /^(For )?(Shoppers?|Organizers?)( FAQs?)?$/i });
        console.log('tabs', await tabs.allInnerTexts());
        for (const tab of ['Shopper', 'Organizer']) {
          const b = page.getByRole('button', { name: new RegExp(tab, 'i') }).or(page.getByRole('tab', { name: new RegExp(tab, 'i') })).first();
          if (await b.count()) { await b.click().catch(() => {}); await page.waitForTimeout(300); }
          for (const q of qs) {
            const head = page.getByRole('button', { name: q.name }).first();
            if (!(await head.count())) continue;
            await head.click();
            await page.waitForTimeout(150);
            shown += ' ' + flat(await text(page));
          }
          await shoot(page, `faq-open-${tab.toLowerCase()}-${view}-${theme}`);
        }
        const norm = (s) => flat(s).replace(/\s+([.,;:)])/g, '$1');
        const missing = qs.filter((q) => !norm(shown).includes(norm(q.acceptedAnswer.text).slice(0, 160)));
        check('6-faq', 'structured answers equal the answers on the page', missing.length === 0, missing.map((q) => `${q.name} => ${q.acceptedAnswer.text.slice(0, 200)}`).join('\n') || '10 of 10 match');
      }
      await page.close();
    });
    await step('6-blog', `blog index ${view} ${theme}`, async () => {
      const page = await ctx.newPage();
      await page.clock.install({ time: new Date(Date.now() + 60 * 86400000) });
      await open(ctx, '/blog', { page });
      // The index was built with today's clock. In real life it is rebuilt every hour; here the site is asked to rebuild it.
      const r = await ctx.request.post(`${require('../lib.cjs').BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { data: { paths: ['/blog'] } });
      console.log('rebuild /blog', r.status(), (await r.text()).slice(0, 200));
      await page.waitForTimeout(1500);
      await open(ctx, '/blog', { page });
      const links = await page.locator('a[href^="/blog/"]').evaluateAll((a) => a.map((x) => x.getAttribute('href')));
      check('6-blog', `index lists the six posts ${view} ${theme}`, POSTS.every((p) => links.includes(`/blog/${p}`)), `missing: ${POSTS.filter((p) => !links.includes(`/blog/${p}`)).join(', ') || 'none'} of ${links.length} links`, await shoot(page, `blog-index-${view}-${theme}`, { full: false }));
      await page.close();
    });
    for (const slug of POSTS) await step('6-blog', `${slug} ${view} ${theme}`, async () => {
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => m.type() === 'error' && !/ERR_FAILED|Failed to load resource|_vercel/.test(m.text()) && errors.push(m.text().slice(0, 200)));
      await page.clock.install({ time: new Date(Date.now() + 60 * 86400000) });
      await open(ctx, `/blog/${slug}`, { page });
      const info = await page.evaluate(() => {
        const main = document.querySelector('article') || document.querySelector('main') || document.body;
        return { h1: [...document.querySelectorAll('h1')].map((h) => h.innerText), h2: [...main.querySelectorAll('h2,h3')].map((h) => h.innerText), body: main.innerText, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, dead: [...main.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')) };
      });
      const shot = await shoot(page, `blog-${slug}-${view}-${theme}`);
      if ((view === 'desk') === (theme === 'light')) await L2.pix(page, `blog-${slug}-top-${view}-${theme}`);
      else await L2.pix(page, `blog-${slug}-middle-${view}-${theme}`, page.locator('article h2, main h2').nth(2));
      const raw = info.body.match(/\*\*|__|^#{1,4} |^\s*> |\]\(|`|&(amp|quot|rsquo|ldquo|#39);|undefined|\[object/m);
      check('6-blog', `${slug} ${view} ${theme}`, info.h1.length === 1 && info.h2.length >= 2 && !raw && info.wide <= 1 && !errors.length,
        `h1=${info.h1.join('/')} | headings=${info.h2.length} | literal=${raw ? raw[0] : 'none'} | wide=${info.wide} | errors=${errors.join(' ; ') || 'none'}`, shot);
      if (view === 'desk' && theme === 'light') console.log(`TEXT ${slug}\n${info.body.slice(0, 7000)}\nLINKS ${[...new Set(info.dead)].join(' ')}`);
      await page.close();
    });
    await ctx.close();
  }
});
