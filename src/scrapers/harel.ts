import { type CookieData, type Frame, type Page } from 'puppeteer';
import { ScraperProgressTypes } from '../definitions';
import { getDebug } from '../helpers/debug';
import { type TransactionsAccount } from '../transactions';
import { BaseScraperWithBrowser } from './base-scraper-with-browser';
import { ScraperErrorTypes, createGenericError } from './errors';
import { type ScraperLoginResult, type ScraperScrapingResult } from './interface';

const debug = getDebug('harel');

const LOGIN_URL = 'https://www.harel-group.co.il/Pages/login-Page/Login.aspx';
const PRODUCTS_URL = 'https://www.harel-group.co.il/personal-info/my-harel/Pages/client-view.aspx';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_FIELD_SELECTOR =
  'input[name="otp"], input[name="otp1"], input[id="otp"], input[autocomplete="one-time-code"]';

const PRODUCT_KEYWORDS = [
  'קרן השתלמות',
  'השתלמות',
  'קופת גמל',
  'גמל להשקעה',
  'גמל',
  'קרן פנסיה',
  'פנסיה',
  'תגמולים',
  'פיצויים',
  'ביטוח מנהלים',
  'קצבה',
  'חיסכון',
];

const DISMISS_MODAL_LABELS = ['הבנתי, תודה', 'הבנתי', 'אישור', 'סגירה', 'סגור', 'קיבלתי'];
const OPEN_LOGIN_LABELS = ['כניסה לאזור האישי', 'כניסה'];
const SUBMIT_LOGIN_LABELS = ['המשך', 'כניסה', 'שלח'];

export type HarelProductType =
  | 'pension'
  | 'keren_hishtalmut'
  | 'kupat_gemel'
  | 'gemel_lehashkaa'
  | 'managers_insurance'
  | 'savings';

export type HarelPersistentState = {
  v: 1;
  savedAt: number;
  cookies: CookieData[];
};

export type HarelTileHit = {
  label: string;
  balance: number;
};

type ScraperSpecificCredentials = { id: string; phoneNumber: string } & (
  | {
      otpCodeRetriever: () => Promise<string>;
    }
  | {
      otpLongTermToken: string;
    }
);

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

export function normalizeHarelId(raw: string): string | null {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length < 5 || digits.length > 9) {
    return null;
  }
  return digits.padStart(9, '0');
}

export function normalizeHarelPhone(raw: string): string | null {
  let digits = (raw || '').replace(/\D/g, '');
  if (digits.startsWith('9725') && digits.length === 12) {
    digits = `0${digits.slice(3)}`;
  } else if (digits.startsWith('5') && digits.length === 9) {
    digits = `0${digits}`;
  }
  if (!/^05\d{8}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function classifyPensionProduct(label: string): HarelProductType {
  const text = (label || '').trim();
  if (text.includes('השתלמות')) {
    return 'keren_hishtalmut';
  }
  if (text.includes('גמל להשקעה')) {
    return 'gemel_lehashkaa';
  }
  if (text.includes('גמל')) {
    return 'kupat_gemel';
  }
  if (text.includes('מנהלים')) {
    return 'managers_insurance';
  }
  if (text.includes('פנסיה') || text.includes('תגמולים') || text.includes('פיצויים') || text.includes('קצבה')) {
    return 'pension';
  }
  return 'savings';
}

export function encodeHarelPersistentState(state: HarelPersistentState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

export function decodeHarelPersistentState(encoded: string): HarelPersistentState | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<HarelPersistentState>;
    if (
      parsed?.v === 1 &&
      typeof parsed.savedAt === 'number' &&
      Array.isArray(parsed.cookies) &&
      parsed.cookies.length > 0
    ) {
      if (Date.now() - parsed.savedAt > SESSION_MAX_AGE_MS) {
        return null;
      }
      return parsed as HarelPersistentState;
    }
    return null;
  } catch {
    return null;
  }
}

export function dedupHarelTiles(hits: HarelTileHit[]): TransactionsAccount[] {
  const byBalance = new Map<number, string>();
  for (const item of hits) {
    if (!Number.isFinite(item.balance) || item.balance < 0) continue;
    const rounded = Math.round(item.balance * 100) / 100;
    const cleanLabel = (item.label || '').replace(/\s+/g, ' ').trim() || 'חיסכון';
    const prev = byBalance.get(rounded);
    if (prev === undefined || cleanLabel.length < prev.length) {
      byBalance.set(rounded, cleanLabel);
    }
  }

  return [...byBalance.entries()].map(([balance, label]) => ({
    accountNumber: `harel:${label}`,
    label,
    productType: classifyPensionProduct(label),
    balance,
    currency: 'ILS',
    txns: [],
  }));
}

async function fillField(page: Page, selector: string, value: string): Promise<boolean> {
  const handles = await page.$$(selector).catch(() => []);
  if (handles.length === 0) {
    return false;
  }

  let target = handles[0];
  for (const handle of handles) {
    const box = await handle.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
      target = handle;
      break;
    }
  }

  try {
    await target.click({ clickCount: 3 });
    await target.type(value, { delay: 40 });
  } catch {
    // Fallback JS fill below still updates React/Angular controlled inputs.
  }

  await target
    .evaluate((el, val) => {
      const input = el as HTMLInputElement;
      input.focus();
      input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('blur', { bubbles: true }));
    }, value)
    .catch(() => {});

  return true;
}

async function clickByText(page: Page, labels: string[]): Promise<boolean> {
  try {
    return await page.evaluate(wanted => {
      const norm = (s: string) => (s || '').replace(/\s+/g, ' ').trim();
      const off = (n: Element) =>
        Boolean((n as HTMLButtonElement).disabled) || n.getAttribute('aria-disabled') === 'true';

      for (const label of wanted) {
        const controls = Array.from(
          document.querySelectorAll('button, input[type=submit], input[type=button], a, [role=button]'),
        );
        let hit = controls.find(n => {
          const el = n as HTMLElement & { value?: string };
          const t = norm(el.innerText || el.value || n.getAttribute('aria-label') || '');
          return !off(n) && (t === label || t.includes(label));
        });

        if (!hit) {
          const plain = Array.from(document.querySelectorAll('span, div, a, p, li')).filter(
            n => norm((n as HTMLElement).innerText || '') === label && !off(n),
          );
          plain.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
          hit = plain[0];
        }

        if (hit) {
          ((hit.closest('button, a, [role=button]') || hit) as HTMLElement).click();
          return true;
        }
      }
      return false;
    }, labels);
  } catch {
    return false;
  }
}

async function extractTilesFromFrame(frame: Frame): Promise<HarelTileHit[]> {
  const tryRead = async (requireKeyword: boolean): Promise<HarelTileHit[]> => {
    try {
      return await frame.evaluate(
        (keywords, mustMatchKeyword) => {
          const results: Array<{ label: string; balance: number }> = [];
          const blocks = Array.from(document.querySelectorAll('div, section, li, article'));
          for (const block of blocks) {
            const text = ((block as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 220) continue;
            if (mustMatchKeyword) {
              if (!keywords.some(k => text.includes(k))) continue;
            } else if (!text.includes('₪')) {
              continue;
            }

            let largest = 0;
            for (const match of text.match(/[\d][\d.,]{3,}/g) || []) {
              const value = parseFloat(match.replace(/[^\d.,]/g, '').replace(/,/g, ''));
              if (Number.isFinite(value) && value > largest) {
                largest = value;
              }
            }
            if (largest < 1000) continue;

            const label = text
              .replace(/[\d][\d.,]*\s*₪?|₪/g, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 60);
            results.push({ label: label || 'חיסכון', balance: largest });
          }
          return results;
        },
        PRODUCT_KEYWORDS,
        requireKeyword,
      );
    } catch {
      return [];
    }
  };

  const keywordHits = await tryRead(true);
  if (keywordHits.length > 0) {
    return keywordHits;
  }
  return tryRead(false);
}

export default class HarelScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  private prefetchedAccounts?: TransactionsAccount[];

  protected getViewPort() {
    return this.options.viewportSize ?? { width: 1280, height: 900 };
  }

  private async prepareStealthPage(): Promise<void> {
    await this.page.setUserAgent(USER_AGENT);
    await this.page.setExtraHTTPHeaders({ 'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8' });
    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  }

  private async capturePersistentState(): Promise<string | undefined> {
    try {
      const cookies = await this.page.browser().cookies();
      if (!cookies || cookies.length === 0) {
        return undefined;
      }
      return encodeHarelPersistentState({
        v: 1,
        savedAt: Date.now(),
        cookies,
      });
    } catch (e) {
      debug(`Failed to capture Harel cookies: ${(e as Error).message}`);
      return undefined;
    }
  }

  private async restoreCookies(cookies: CookieData[]): Promise<void> {
    try {
      await this.page.browser().setCookie(...cookies);
    } catch (e) {
      debug(`Failed to restore batch Harel cookies (${(e as Error).message}); retrying individually`);
      for (const cookie of cookies) {
        try {
          await this.page.browser().setCookie(cookie);
        } catch {
          // Skip cookies rejected by domain/flag constraints.
        }
      }
    }
  }

  private async readClientViewAccounts(timeoutMs: number): Promise<TransactionsAccount[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (/login/i.test(this.page.url())) {
        return [];
      }

      await clickByText(this.page, DISMISS_MODAL_LABELS);

      const frame = this.page.frames().find(f => /client-view|digital\.harel/.test(f.url()));
      if (frame) {
        const hits = await extractTilesFromFrame(frame);
        if (hits.length > 0) {
          return dedupHarelTiles(hits);
        }
      }

      // Also inspect main document in case Harel renders tiles outside the iframe.
      const mainHits = await extractTilesFromFrame(this.page.mainFrame());
      if (mainHits.length > 0) {
        return dedupHarelTiles(mainHits);
      }

      await delay(1500);
    }

    return [];
  }

  private async openLoginForm(): Promise<void> {
    await this.page.waitForSelector('button, [role=button]', { timeout: 30_000 }).catch(() => {});
    await delay(1500);

    for (const label of OPEN_LOGIN_LABELS) {
      const point = await this.page
        .evaluate(wanted => {
          const nodes = Array.from(document.querySelectorAll('button, a, [role=button]'));
          for (const node of nodes) {
            const text = ((node as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
            if (text !== wanted) continue;
            const r = node.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
          }
          return null;
        }, label)
        .catch(() => null);

      if (point) {
        await this.page.mouse.click(point.x, point.y);
        await delay(1500);
        const appeared = await this.page
          .waitForSelector('#idUser', { timeout: 8_000 })
          .then(() => true)
          .catch(() => false);
        if (appeared) {
          return;
        }
      }
    }
  }

  private async enterOtpCode(rawCode: string): Promise<void> {
    const digits = rawCode.replace(/\D/g, '');
    const boxes = await this.page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const visible = (el: HTMLInputElement) => Boolean(el.offsetWidth || el.offsetHeight);
      const isSearch = (el: HTMLInputElement) => {
        const id = `${el.id || ''} ${el.getAttribute('name') || ''}`;
        return (
          (el.getAttribute('type') || '').toLowerCase() === 'search' ||
          el.getAttribute('role') === 'searchbox' ||
          /search|חיפוש/i.test(id)
        );
      };

      let picked = inputs.filter(el => {
        const key = el.getAttribute('name') || el.getAttribute('formcontrolname') || el.id || '';
        const oneTimeCode = (el.getAttribute('autocomplete') || '').toLowerCase() === 'one-time-code';
        return (/^otp\d*$/i.test(key) || oneTimeCode) && visible(el) && !el.disabled;
      });

      if (picked.length === 0) {
        picked = inputs.filter(el => {
          const type = (el.getAttribute('type') || 'text').toLowerCase();
          const textLike = ['text', 'tel', 'number', 'password', ''].includes(type);
          return textLike && visible(el) && !el.disabled && !el.readOnly && !el.value && !isSearch(el);
        });
      }

      picked.forEach((el, i) => el.setAttribute('data-harel-otp', String(i)));
      return picked.length;
    });

    if (boxes >= 2) {
      for (let i = 0; i < boxes && i < digits.length; i += 1) {
        await this.page.click(`[data-harel-otp="${i}"]`).catch(() => {});
        await this.page.type(`[data-harel-otp="${i}"]`, digits[i] ?? '', { delay: 65 });
      }
    } else if (boxes === 1) {
      await this.page.click('[data-harel-otp="0"]', { clickCount: 3 }).catch(() => {});
      await this.page.type('[data-harel-otp="0"]', digits, { delay: 55 });
    }

    await delay(500);

    const submitted = await this.page.evaluate(() => {
      const norm = (s: string) => (s || '').replace(/\s+/g, ' ').trim();
      const labels = ['המשך', 'אישור', 'כניסה', 'התחברות', 'שלח', 'Continue', 'Submit', 'Verify'];
      const isResend = (t: string) => /שוב|חוזר|resend|send.?again|שלחו לי/i.test(t);
      const field = document.querySelector('[data-harel-otp]');
      const scopes: ParentNode[] = [];
      if (field) {
        const dialog = field.closest('[role=dialog], dialog, [class*="modal" i], [class*="dialog" i], form');
        if (dialog) scopes.push(dialog);
      }
      scopes.push(document);

      for (const scope of scopes) {
        const controls = Array.from(scope.querySelectorAll('button, input[type=submit], [role=button]')).filter(b => {
          const btn = b as HTMLButtonElement;
          return !btn.disabled && !isResend(norm(btn.innerText || btn.value || ''));
        });

        let hit = controls.find(b => {
          const btn = b as HTMLButtonElement;
          return labels.includes(norm(btn.innerText || btn.value || ''));
        });
        if (!hit) {
          hit = controls.find(b => {
            const btn = b as HTMLButtonElement;
            const t = norm(btn.innerText || btn.value || '');
            return labels.some(l => t.includes(l));
          });
        }
        if (hit) {
          ((hit.closest('button, a, [role=button]') || hit) as HTMLElement).click();
          return true;
        }
      }
      return false;
    });

    if (!submitted) {
      await this.page.keyboard.press('Enter');
    }
  }

  private async tryResumeWithSavedSession(saved: HarelPersistentState): Promise<ScraperLoginResult | null> {
    debug('Attempting to resume saved Harel browser session');
    await this.restoreCookies(saved.cookies);

    try {
      await this.page.goto(PRODUCTS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (e) {
      debug(`Saved session navigation failed: ${(e as Error).message}`);
      return null;
    }

    if (/login/i.test(this.page.url())) {
      debug('Saved Harel session redirected to Login.aspx');
      return null;
    }

    const accounts = await this.readClientViewAccounts(35_000);
    if (accounts.length === 0) {
      debug('Saved Harel session did not render products; treating session as expired');
      return null;
    }

    this.prefetchedAccounts = accounts;
    const persistentOtpToken = await this.capturePersistentState();
    return {
      success: true,
      ...(persistentOtpToken ? { persistentOtpToken } : {}),
    };
  }

  async login(credentials: ScraperSpecificCredentials): Promise<ScraperLoginResult> {
    this.emitProgress(ScraperProgressTypes.LoggingIn);
    this.prefetchedAccounts = undefined;

    const normalizedId = normalizeHarelId(credentials.id || '');
    if (!normalizedId) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return createGenericError('A valid Israeli ID number (5-9 digits) is required for Harel');
    }

    const normalizedPhone = normalizeHarelPhone(credentials.phoneNumber || '');
    if (!normalizedPhone) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return createGenericError('A valid Israeli mobile phone number (05X-XXX-XXXX) is required for Harel');
    }

    await this.prepareStealthPage();

    // 1. Try resuming an existing saved cookie session first.
    if ('otpLongTermToken' in credentials && credentials.otpLongTermToken) {
      const saved = decodeHarelPersistentState(credentials.otpLongTermToken);
      if (saved) {
        const resumed = await this.tryResumeWithSavedSession(saved);
        if (resumed?.success) {
          this.emitProgress(ScraperProgressTypes.LoginSuccess);
          return resumed;
        }
      }

      if (!('otpCodeRetriever' in credentials) || typeof credentials.otpCodeRetriever !== 'function') {
        this.emitProgress(ScraperProgressTypes.LoginFailed);
        return {
          success: false,
          errorType: ScraperErrorTypes.TwoFactorRetrieverMissing,
          errorMessage: 'Saved Harel session has expired; SMS OTP verification is required',
        };
      }
    }

    if (!('otpCodeRetriever' in credentials) || typeof credentials.otpCodeRetriever !== 'function') {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.TwoFactorRetrieverMissing,
        errorMessage: 'otpCodeRetriever is required when no active Harel session is available',
      };
    }

    // 2. Interactive passwordless SMS OTP login.
    debug('Opening Harel login portal');
    await this.page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await this.openLoginForm();

    let idFilled = false;
    for (let attempt = 1; attempt <= 4 && !idFilled; attempt += 1) {
      const ready = await this.page
        .waitForSelector('#idUser', { timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      if (!ready) {
        await this.openLoginForm();
        continue;
      }
      await delay(1000);
      idFilled = await fillField(this.page, '#idUser', normalizedId);
    }

    if (!idFilled) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return createGenericError('Could not locate Harel login form (#idUser)');
    }

    const phoneFilled = await fillField(this.page, '#phone', normalizedPhone);
    if (!phoneFilled) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return createGenericError('Could not locate Harel phone field (#phone)');
    }

    await delay(600);
    if (!(await clickByText(this.page, SUBMIT_LOGIN_LABELS))) {
      await this.page.keyboard.press('Enter');
    }

    debug('Waiting for Harel SMS OTP prompt');
    const otpAppeared = await this.page
      .waitForSelector(OTP_FIELD_SELECTOR, { timeout: 45_000 })
      .then(() => true)
      .catch(() => false);

    if (!otpAppeared) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: 'Harel did not show the SMS OTP prompt; check your ID number and phone number',
      };
    }

    debug('Awaiting SMS OTP code from otpCodeRetriever');
    const otpCode = await credentials.otpCodeRetriever();
    await this.enterOtpCode((otpCode || '').trim());

    debug('Waiting for Harel login completion after OTP submission');
    await delay(5000);

    // Check for explicit invalid OTP message before navigating to client-view.
    const invalidOtp = await this.page
      .evaluate(() => {
        const text = document.body?.innerText || '';
        return /הקוד שהוקלד אינו תקין|קוד אימות שגוי|קוד שגוי/.test(text);
      })
      .catch(() => false);

    if (invalidOtp) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: 'Harel rejected the SMS verification code',
      };
    }

    debug('Navigating to Harel client-view products page');
    await this.page.goto(PRODUCTS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await delay(3000);

    if (/login/i.test(this.page.url())) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: 'Harel did not complete sign-in after SMS verification',
      };
    }

    const accounts = await this.readClientViewAccounts(60_000);
    if (accounts.length === 0) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return createGenericError('Signed in to Harel, but no pension or Keren Hishtalmut balances were found');
    }

    this.prefetchedAccounts = accounts;
    const persistentOtpToken = await this.capturePersistentState();
    this.emitProgress(ScraperProgressTypes.LoginSuccess);

    return {
      success: true,
      ...(persistentOtpToken ? { persistentOtpToken } : {}),
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async fetchData(): Promise<ScraperScrapingResult> {
    if (!this.prefetchedAccounts) {
      return createGenericError('login() was not called or returned no Harel accounts');
    }

    return {
      success: true,
      accounts: this.prefetchedAccounts,
    };
  }
}
