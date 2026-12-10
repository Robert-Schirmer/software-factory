import type { Page } from 'playwright';
import { startGuardedProxy } from '../integrations/guarded-proxy';
import { checkPublicUrl } from '../integrations/public-address';
import { launchBrowser } from './screenshots';

/**
 * Opens a third-party website in a headless browser and captures how it looks
 * and moves: viewport screenshots right after loading and at several scroll
 * positions (each shortly after scrolling and again a moment later, so
 * entrance animations show up as a difference), plus what the page reports
 * about its animations and the libraries it loads.
 *
 * The page is untrusted. All its traffic goes through the guarded proxy
 * (public addresses only, byte limit); WebSockets, service workers, downloads,
 * permissions and non-proxied WebRTC are off; the whole visit is time-limited.
 * Nothing from the page is executed outside the browser.
 */

const VIEWPORT = { width: 1280, height: 800 };
const MAX_BYTES = 60 * 1024 * 1024;
const MAX_SCROLL_STOPS = 4;
const MAX_VISIT_MS = 90_000;

export type ReferenceFrame = { label: string; image: Uint8Array };

export type ReferenceCapture = {
  url: string;
  title: string;
  frames: ReferenceFrame[];
  /** Animation libraries and embeds the page uses. */
  libraries: string[];
  /** Animations running at some point during the visit (CSS animations, transitions, Web Animations). */
  animations: string[];
  /** @keyframes defined by the page's readable stylesheets. */
  keyframes: string[];
  respectsReducedMotion: boolean;
  notes: string[];
};

type PageReport = {
  title: string;
  libraries: string[];
  animations: string[];
  keyframes: string[];
  reducedMotion: boolean;
  height: number;
};

/**
 * Runs inside the page. A plain script string, not a function: bundlers add
 * helpers (like esbuild's __name) to functions that don't exist in the page.
 */
const INSPECT_PAGE = `(() => {
  const w = window;
  const has = selector => document.querySelector(selector) !== null;
  const checks = [
    ['GSAP', Boolean(w.gsap || w.TweenMax)],
    ['GSAP ScrollTrigger', Boolean(w.ScrollTrigger)],
    ['AOS (animate on scroll)', Boolean(w.AOS) || has('[data-aos]')],
    ['Lottie animations', Boolean(w.lottie || w.bodymovin) || has('lottie-player, dotlottie-player, dotlottie-wc')],
    ['Three.js (3D / WebGL)', Boolean(w.THREE)],
    ['Spline 3D embed', has('spline-viewer') || has('script[src*="splinetool"]')],
    ['Rive animations', Boolean(w.rive) || has('canvas[data-rive], rive-canvas')],
    ['Lenis smooth scrolling', Boolean(w.Lenis || w.lenis) || document.documentElement.classList.contains('lenis')],
    ['Locomotive Scroll', Boolean(w.LocomotiveScroll) || has('[data-scroll-container]')],
    ['Swiper slider', Boolean(w.Swiper) || has('.swiper')],
    ['Splide slider', Boolean(w.Splide) || has('.splide')],
    ['anime.js', Boolean(w.anime)],
    ['Barba.js page transitions', Boolean(w.barba) || has('[data-barba]')],
    ['Typed.js typing effect', Boolean(w.Typed)],
    ['SplitType / Splitting text effects', Boolean(w.SplitType || w.Splitting)],
    ['ScrollReveal', Boolean(w.ScrollReveal)],
    ['WOW.js', Boolean(w.WOW)],
    ['Motion (motion.dev)', Boolean(w.Motion)],
    ['Webflow interactions', Boolean(w.Webflow) || has('[data-w-id]')],
    ['Framer site', has('[data-framer-name], [data-framer-appear-id]')],
    ['Animate.css classes', has('[class*="animate__"]')],
    ['Autoplaying background video', has('video[autoplay]')],
    ['Canvas drawing', has('canvas')],
  ];
  const describe = target => {
    if (!target || !target.tagName) return 'page';
    const classes = [...target.classList].slice(0, 2).map(name => '.' + name).join('');
    return (target.tagName.toLowerCase() + classes).slice(0, 60);
  };
  const animations = document.getAnimations().slice(0, 40).map(animation => {
    const effect = animation.effect;
    const timing = effect && effect.getTiming ? effect.getTiming() : {};
    const what = 'animationName' in animation
      ? 'CSS animation "' + animation.animationName + '"'
      : 'transitionProperty' in animation
        ? 'transition of ' + animation.transitionProperty
        : 'scripted animation';
    return what + ' on ' + describe(effect && effect.target) + ', ' + (timing.duration ?? '?') + 'ms, ' + (timing.easing || '') + (timing.iterations === Infinity ? ', loops' : '');
  });
  const keyframes = [];
  let reducedMotion = false;
  const walk = rules => {
    for (const rule of [...rules]) {
      if (rule instanceof CSSKeyframesRule && keyframes.length < 25) keyframes.push(rule.cssText.replace(/\\s+/g, ' ').slice(0, 300));
      if (rule instanceof CSSMediaRule) {
        if (/prefers-reduced-motion/.test(rule.conditionText)) reducedMotion = true;
        walk(rule.cssRules);
      }
    }
  };
  for (const sheet of [...document.styleSheets]) {
    try { walk(sheet.cssRules); } catch { /* cross-origin stylesheet */ }
  }
  return {
    title: String(document.title).slice(0, 100),
    libraries: checks.filter(check => check[1]).map(check => check[0]),
    animations,
    keyframes,
    reducedMotion,
    height: document.documentElement.scrollHeight,
  };
})()`;

const inspectPage = (page: Page) => page.evaluate(INSPECT_PAGE) as Promise<PageReport>;

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function captureReferenceSite(rawUrl: string): Promise<ReferenceCapture> {
  const start = checkPublicUrl(rawUrl).toString();
  const proxy = await startGuardedProxy({ maxBytes: MAX_BYTES });
  const browser = await launchBrowser({
    proxy: { server: proxy.server },
    args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'],
  });
  const notes: string[] = [];
  // Hard stop for the whole visit, whatever the page does.
  const deadline = setTimeout(() => void browser.close().catch(() => undefined), MAX_VISIT_MS);
  try {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      serviceWorkers: 'block',
      acceptDownloads: false,
      reducedMotion: 'no-preference',
      locale: 'en-US',
    });
    // Second line of defense before the proxy: refuse local names and addresses outright.
    await context.route('**/*', route => {
      try {
        checkPublicUrl(route.request().url());
      } catch {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    await context.routeWebSocket(/.*/, socket => socket.close());
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.dismiss().catch(() => undefined));
    page.on('popup', popup => popup.close().catch(() => undefined));

    const frames: ReferenceFrame[] = [];
    const snap = async (label: string) => {
      frames.push({ label, image: await page.screenshot({ type: 'jpeg', quality: 70 }) });
    };
    const response = await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!response || response.status() >= 400) throw new Error(`The page answered with HTTP ${response?.status() ?? 'no response'}.`);
    await pause(300);
    await snap('Right after loading (0.3s)');
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => notes.push('The page kept loading for over 10 seconds.'));
    await pause(900);
    await snap('1.5s after loading');
    const first = await inspectPage(page);
    const stops = Math.min(MAX_SCROLL_STOPS, Math.max(0, Math.ceil(first.height / VIEWPORT.height) - 1));
    const seen = new Set(first.animations);
    for (let stop = 1; stop <= stops; stop++) {
      // Wheel events, so scroll libraries that listen for them react like they would for a person.
      await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
      await page.mouse.wheel(0, VIEWPORT.height);
      await pause(250);
      await snap(`Scrolled down ${stop} screen${stop > 1 ? 's' : ''}, just after scrolling`);
      for (const animation of (await inspectPage(page)).animations) seen.add(animation);
      await pause(1000);
      await snap(`Scrolled down ${stop} screen${stop > 1 ? 's' : ''}, a second later`);
    }
    if (first.height > VIEWPORT.height * (MAX_SCROLL_STOPS + 1)) notes.push(`Only the first ${MAX_SCROLL_STOPS + 1} screens of the page were looked at.`);
    const last = await inspectPage(page);
    if (proxy.refused.size) notes.push(`Blocked requests to local or private addresses: ${[...proxy.refused].slice(0, 5).join(', ')}`);
    if (proxy.limitReached()) notes.push('The page downloaded more than 60 MB; the rest was cut off.');
    return {
      url: page.url(),
      title: first.title,
      frames,
      libraries: [...new Set([...first.libraries, ...last.libraries])],
      animations: [...seen].slice(0, 40),
      keyframes: last.keyframes,
      respectsReducedMotion: last.reducedMotion,
      notes,
    };
  } catch (error) {
    if (!browser.isConnected()) throw new Error(`The visit took longer than ${MAX_VISIT_MS / 1000} seconds and was stopped.`);
    throw error;
  } finally {
    clearTimeout(deadline);
    await browser.close().catch(() => undefined);
    await proxy.close();
  }
}
