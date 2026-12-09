import crypto from 'crypto';
import moment, { type Moment } from 'moment-timezone';
import { ScraperProgressTypes } from '../definitions';
import getAllMonthMoments from '../helpers/dates';
import { getDebug } from '../helpers/debug';
import {
  filterOldTransactions,
  fixInstallments,
  getRawTransaction,
  sortTransactionsByDate,
} from '../helpers/transactions';
import {
  type Transaction,
  type TransactionInstallments,
  TransactionStatuses,
  TransactionTypes,
  type TransactionsAccount,
} from '../transactions';
import { BaseScraper } from './base-scraper';
import { ScraperErrorTypes } from './errors';
import { type ScraperLoginResult, type ScraperOptions, type ScraperScrapingResult } from './interface';

const debug = getDebug('max-api');

export const MAX_LCAPI_BASE_URL = 'https://mpg.max.co.il/MPG49/DRS04/TPS2/lcapi';
const APP_ID = '505';
const APP_TP = '756';
const APP_CV = '20.90.1';
const APP_BVER = '20.90.1.37';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const MAX_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  Accept: 'application/json',
  'Cache-Control': 'No-Transform',
  'X-Requested-With': 'com.leumicard.wallet',
  'User-Agent': 'okhttp/4.12.0',
};

const ORIGINAL_CURRENCY_FIELDS = [
  'OriginalCurrency',
  'OriginalCurrencyCode',
  'OriginalCurrencyIso',
  'OriginalCurrencySymbol',
  'PurchaseCurrency',
  'DealCurrency',
] as const;

const CURRENCY_BY_SYMBOL: Record<string, string> = {
  '₪': 'ILS',
  'ש"ח': 'ILS',
  'ש״ח': 'ILS',
  שח: 'ILS',
  NIS: 'ILS',
  $: 'USD',
  US$: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'JPY',
  'JP¥': 'JPY',
  'CN¥': 'CNY',
  '₩': 'KRW',
  '₹': 'INR',
  '₺': 'TRY',
  '₽': 'RUB',
  '฿': 'THB',
  '₫': 'VND',
  zł: 'PLN',
  Kč: 'CZK',
  'Fr.': 'CHF',
};

const CURRENCY_BY_NUMERIC: Record<number, string> = {
  36: 'AUD',
  124: 'CAD',
  156: 'CNY',
  203: 'CZK',
  208: 'DKK',
  344: 'HKD',
  348: 'HUF',
  352: 'ISK',
  356: 'INR',
  360: 'IDR',
  376: 'ILS',
  392: 'JPY',
  400: 'JOD',
  410: 'KRW',
  458: 'MYR',
  484: 'MXN',
  554: 'NZD',
  578: 'NOK',
  608: 'PHP',
  643: 'RUB',
  702: 'SGD',
  704: 'VND',
  710: 'ZAR',
  752: 'SEK',
  756: 'CHF',
  764: 'THB',
  784: 'AED',
  818: 'EGP',
  826: 'GBP',
  840: 'USD',
  941: 'RSD',
  946: 'RON',
  949: 'TRY',
  975: 'BGN',
  978: 'EUR',
  981: 'GEL',
  985: 'PLN',
  986: 'BRL',
};

export type MaxApiCredentials = {
  username: string;
  password: string;
  otpCodeRetriever?: () => Promise<string>;
  otpLongTermToken?: string;
};

interface MaxApiGen {
  UAuth?: boolean;
  Status?: number;
  RC?: number;
  Msg?: string;
  NewSId?: string;
}

interface MaxApiCard {
  Index?: number | string;
  Number?: string;
  Name?: string;
  Balance?: string;
}

interface MaxApiRawTransaction {
  Type?: number;
  CNum?: string | number;
  TId?: string | number;
  OriginalARN?: string | number;
  MerchantDescription?: string;
  CName?: string;
  PaymentCurrency?: string | number | null;
  PaymentDate?: string | null;
  PurchaseDateTime?: string | null;
  PurchaseDate?: string | null;
  ActualPayment?: string | number | null;
  OriginalAmount?: string | number | null;
  OriginalAmountDouble?: string | number | null;
  OriginalCurrency?: string | number | null;
  OriginalCurrencyCode?: string | number | null;
  OriginalCurrencyIso?: string | number | null;
  OriginalCurrencySymbol?: string | number | null;
  PurchaseCurrency?: string | number | null;
  DealCurrency?: string | number | null;
  PlanDesc?: string | null;
  Comments?: string | null;
  [key: string]: unknown;
}

interface MaxApiTransSections {
  ListCycleDate?: MaxApiRawTransaction[] | null;
  ListImmediate?: MaxApiRawTransaction[] | null;
  ListForeign?: MaxApiRawTransaction[] | null;
  ListMoneyPockets?: MaxApiRawTransaction[] | null;
  ListRefunds?: MaxApiRawTransaction[] | null;
  ListApprovals?: MaxApiRawTransaction[] | null;
}

interface MaxApiResponse {
  DO?: {
    Gen?: MaxApiGen;
    ErrorMessage?: string;
    DLCards?: MaxApiCard[];
    ScreenId?: number;
    DO305?: {
      Gen?: MaxApiGen;
      DLCards?: MaxApiCard[];
    };
    Pnl?: {
      Cards?: MaxApiCard[];
    };
    Trans?: MaxApiTransSections;
  };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function normalizeCurrency(value: unknown, fallback?: string): string | undefined {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return CURRENCY_BY_NUMERIC[Math.trunc(value)] ?? fallback;
  }
  if (typeof value !== 'string') {
    return fallback;
  }
  const text = value.trim();
  if (!text) {
    return fallback;
  }
  if (/^\d+$/.test(text)) {
    return CURRENCY_BY_NUMERIC[parseInt(text, 10)] ?? fallback;
  }
  if (Object.prototype.hasOwnProperty.call(CURRENCY_BY_SYMBOL, text)) {
    return CURRENCY_BY_SYMBOL[text];
  }
  if (/^[A-Za-z]{3}$/.test(text)) {
    return text.toUpperCase();
  }
  return fallback;
}

export function currencyFromAmountText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const marker = value.replace(/[\d.,\s+-]/g, '');
  return marker ? normalizeCurrency(marker) : undefined;
}

function resolveOriginalCurrency(raw: MaxApiRawTransaction, paymentCurrency: string): string {
  for (const field of ORIGINAL_CURRENCY_FIELDS) {
    const curr = normalizeCurrency(raw[field]);
    if (curr) {
      return curr;
    }
  }
  return currencyFromAmountText(raw.OriginalAmount) ?? paymentCurrency;
}

function extractNumber(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return undefined;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const cleaned = raw
      .replace(/%/g, '')
      .replace(/₪/g, '')
      .replace(/ש"ח/g, '')
      .replace(/ש''ח/g, '')
      .replace(/שח/g, '')
      .replace(/,/g, '')
      .trim();
    if (!cleaned) {
      return undefined;
    }
    const direct = Number(cleaned);
    if (Number.isFinite(direct)) {
      return direct;
    }
    const match = cleaned.match(/[-+]?\d+(?:\.\d+)?/);
    if (match) {
      const parsed = Number(match[0]);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  return undefined;
}

export function parseAmount(val: unknown): number {
  if (val === null || val === undefined || val === '') {
    return 0;
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : 0;
  }
  if (typeof val !== 'string') {
    return 0;
  }
  const cleaned = val.replace(/[₪$€£,]/g, '').trim();
  const match = cleaned.match(/[-+]?\d+(?:\.\d+)?/);
  if (!match) {
    return 0;
  }
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function parseFrameLimits(balanceText?: string | null): {
  creditLimit?: number;
  openToBuy?: number;
} {
  if (!balanceText) {
    return {};
  }
  const matches = String(balanceText).match(/\d[\d,]*(?:\.\d+)?/g);
  if (!matches || matches.length < 2) {
    return {};
  }
  const openToBuy = Number(matches[0].replace(/,/g, ''));
  const creditLimit = Number(matches[1].replace(/,/g, ''));
  if (!Number.isFinite(openToBuy) || !Number.isFinite(creditLimit)) {
    return {};
  }
  return { creditLimit, openToBuy };
}

export function parseMaxApiDate(value?: string | null): Moment | null {
  if (!value || typeof value !== 'string') {
    return null;
  }
  const text = value.trim();
  if (!text || text.startsWith('0001-')) {
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = moment(text);
    if (parsed.isValid()) {
      return parsed;
    }
  }

  const formats = ['DD.MM.YYYY', 'DD/MM/YYYY', 'DD.MM.YY', 'DD/MM/YY'];
  for (const fmt of formats) {
    const parsed = moment(text, fmt, true);
    if (parsed.isValid()) {
      return parsed;
    }
  }

  const embedded = text.match(/(\d{2})[./](\d{2})[./](\d{4})/);
  if (embedded) {
    const parsed = moment(`${embedded[3]}-${embedded[2]}-${embedded[1]}`, 'YYYY-MM-DD', true);
    if (parsed.isValid()) {
      return parsed;
    }
  }

  return null;
}

export function mapMaxApiTransaction(
  raw: MaxApiRawTransaction,
  status: TransactionStatuses,
  options?: ScraperOptions,
): Transaction | null {
  const purchaseMoment = parseMaxApiDate(raw.PurchaseDateTime ?? raw.PurchaseDate);
  if (!purchaseMoment) {
    return null;
  }

  const paymentMoment = parseMaxApiDate(raw.PaymentDate);
  const processedDate = (paymentMoment ?? purchaseMoment).toISOString();

  const actualAmt = parseAmount(raw.ActualPayment);
  const origDouble = extractNumber(raw.OriginalAmountDouble);
  let origAmt = origDouble !== undefined ? origDouble : parseAmount(raw.OriginalAmount);
  if (origAmt === 0) {
    origAmt = actualAmt;
  }

  const chargedAmount = normalizeZero(-actualAmt);
  const originalAmount = normalizeZero(actualAmt >= 0 ? -origAmt : Math.abs(origAmt));

  const chargedCurrency = normalizeCurrency(raw.PaymentCurrency) ?? currencyFromAmountText(raw.ActualPayment) ?? 'ILS';
  const originalCurrency = resolveOriginalCurrency(raw, chargedCurrency);

  const description = String(raw.MerchantDescription ?? '').trim();
  const comments = String(raw.Comments ?? '').trim();
  const category = String(raw.CName ?? '').trim() || undefined;

  let installments: TransactionInstallments | undefined;
  if (comments.includes('תשלום') && comments.includes('מתוך')) {
    const nums = comments.match(/\d+/g);
    if (nums && nums.length >= 2) {
      installments = {
        number: parseInt(nums[0], 10),
        total: parseInt(nums[1], 10),
      };
    }
  }

  const planDesc = String(raw.PlanDesc ?? '').trim();
  const type =
    installments !== undefined || planDesc === 'תשלומים' || planDesc === 'קרדיט'
      ? TransactionTypes.Installments
      : TransactionTypes.Normal;

  const rawArn = String(raw.OriginalARN ?? raw.TId ?? '').trim();
  const arn = rawArn && !rawArn.startsWith('undefined') && !rawArn.startsWith('null') ? rawArn : undefined;
  const identifier = arn ? (installments ? `${arn}_${installments.number}` : arn) : undefined;

  const txn: Transaction = {
    type,
    identifier,
    date: purchaseMoment.toISOString(),
    processedDate,
    originalAmount,
    originalCurrency,
    chargedAmount,
    chargedCurrency,
    description,
    memo: comments || undefined,
    category,
    installments,
    status,
  };

  if (options?.includeRawTransaction) {
    txn.rawTransaction = getRawTransaction(raw);
  }

  return txn;
}

function prepareTransactions(
  txns: Transaction[],
  startMoment: Moment,
  combineInstallments: boolean,
  enableTransactionsFilterByDate: boolean,
): Transaction[] {
  let cloned = Array.from(txns);
  if (!combineInstallments) {
    cloned = fixInstallments(cloned);
  }
  cloned = sortTransactionsByDate(cloned);
  if (enableTransactionsFilterByDate) {
    cloned = filterOldTransactions(cloned, startMoment, combineInstallments);
  }
  return cloned;
}

class MaxApiScraper extends BaseScraper<MaxApiCredentials> {
  private sid: string;
  private did: string;
  private keyFp: string;
  private fpr: string;
  private fprSdkReqId: string;
  private fprSdk: string;
  private dlCards: MaxApiCard[] = [];
  private loggedIn = false;

  constructor(options: ScraperOptions) {
    super(options);
    this.sid = crypto.randomUUID();
    this.did = `LC_${crypto.randomUUID()}`;
    this.keyFp = crypto.randomUUID();
    this.fpr = sha256Hex(this.keyFp + this.did);
    this.fprSdkReqId = `${Date.now()}.${crypto.randomBytes(4).toString('base64url').slice(0, 6)}`;
    this.fprSdk = crypto.randomBytes(15).toString('base64url').slice(0, 20);
  }

  private loadDeviceToken(rawToken?: string) {
    if (!rawToken) {
      return;
    }
    try {
      const parsed = JSON.parse(rawToken) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.dId === 'string' && parsed.dId.trim()) {
          this.did = parsed.dId.trim();
        }
        if (typeof parsed.keyFp === 'string' && parsed.keyFp.trim()) {
          this.keyFp = parsed.keyFp.trim();
        }
        if (typeof parsed.fpr === 'string' && parsed.fpr.trim()) {
          this.fpr = parsed.fpr.trim();
        } else if (typeof parsed.keyFp === 'string' && parsed.keyFp.trim()) {
          this.fpr = sha256Hex(this.keyFp + this.did);
        }
      }
    } catch {
      debug('Ignoring invalid Max otpLongTermToken JSON');
    }
  }

  private serializeDeviceToken(): string {
    return JSON.stringify({
      dId: this.did,
      keyFp: this.keyFp,
      fpr: this.fpr,
    });
  }

  private buildEnvelope(varsDict?: Record<string, unknown>): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      AppId: APP_ID,
      AppTp: APP_TP,
      DId: this.did,
      Fpr: this.fpr,
      FprSdkReqId: this.fprSdkReqId,
      FprSdk: this.fprSdk,
      SId: this.sid,
      Lang: 'en',
      Pl: '16',
      Cv: APP_CV,
      BVer: APP_BVER,
    };
    if (varsDict !== undefined) {
      payload.vars = varsDict;
    }
    return payload;
  }

  private async postCmd(cmdId: number | string, varsDict?: Record<string, unknown>): Promise<MaxApiResponse> {
    const url = `${MAX_LCAPI_BASE_URL}/C${cmdId}/post`;
    const timeoutMs =
      'timeout' in this.options && typeof this.options.timeout === 'number' && this.options.timeout > 0
        ? this.options.timeout
        : DEFAULT_REQUEST_TIMEOUT_MS;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: MAX_HEADERS,
        body: JSON.stringify(this.buildEnvelope(varsDict)),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Max C${cmdId} failed with HTTP ${response.status}`);
      }
      return (await response.json()) as MaxApiResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  protected async login(credentials: MaxApiCredentials): Promise<ScraperLoginResult> {
    this.emitProgress(ScraperProgressTypes.LoggingIn);
    this.loadDeviceToken(credentials.otpLongTermToken);

    const username = credentials.username?.trim();
    const password = credentials.password;
    if (!username || !password) {
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: "Both 'username' and 'password' are required for Max",
      };
    }

    // 1. Bootstrap session via C391
    debug('Bootstrapping Max mobile API session via C391');
    await this.postCmd(391, {
      lat: 0.0,
      lon: 0.0,
      mod: 'Pixel 3',
      osVer: '11',
      vnum: APP_BVER,
    });

    // 2. Authenticate via C305
    debug('Authenticating Max via C305');
    const r305 = await this.postCmd(305, {
      uName: username,
      pass: password,
      uId: 0,
      eP: false,
      uRecreate: false,
      gistInfo: false,
      swUser: false,
      action: 0,
    });

    const do305 = r305.DO ?? {};
    const gen305 = do305.Gen ?? {};
    if (gen305.UAuth === true && gen305.Status === 0) {
      if (gen305.NewSId) {
        this.sid = String(gen305.NewSId);
      }
      this.dlCards = do305.DLCards ?? [];
      this.loggedIn = true;
      this.emitProgress(ScraperProgressTypes.LoginSuccess);
      return {
        success: true,
        persistentOtpToken: this.serializeDeviceToken(),
      };
    }

    const rc305 = gen305.RC;
    const msg305 = String(gen305.Msg ?? do305.ErrorMessage ?? '');
    if (
      rc305 === 4 ||
      rc305 === 11 ||
      rc305 === 14 ||
      rc305 === 15 ||
      msg305.includes('שגויים') ||
      msg305.includes('אינם נכונים')
    ) {
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: msg305 || 'Invalid Max username or password',
      };
    }
    if (msg305.includes('נחסם') || msg305.includes('נעול') || msg305.includes('ננעל')) {
      return {
        success: false,
        errorType: ScraperErrorTypes.AccountBlocked,
        errorMessage: msg305,
      };
    }

    // 3. One-time device enrollment (C660 -> C661 -> C666) when DId is not yet registered
    debug('Attempting Max one-time device enrollment via C660 -> C661');
    await this.postCmd(660, {});
    const r661 = await this.postCmd(661, {
      hash: 'u52s/9PLKC2',
      overrideRegistration: true,
      password,
      sourceScreen: 2,
      username,
    });

    const do661 = r661.DO ?? {};
    const gen661 = do661.Gen ?? {};
    const rc661 = gen661.RC;
    const msg661 = String(gen661.Msg ?? do661.ErrorMessage ?? '');
    if (rc661 === 11 || msg661.includes('שגויים') || msg661.includes('אינם נכונים')) {
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: msg661 || 'Invalid Max username or password',
      };
    }
    if (msg661.includes('נחסם') || msg661.includes('נעול') || msg661.includes('ננעל')) {
      return {
        success: false,
        errorType: ScraperErrorTypes.AccountBlocked,
        errorMessage: msg661,
      };
    }

    if (do661.ScreenId === 3) {
      if (typeof credentials.otpCodeRetriever !== 'function') {
        return {
          success: false,
          errorType: ScraperErrorTypes.TwoFactorRetrieverMissing,
          errorMessage: 'Max requires one-time SMS verification for this device',
        };
      }

      const otpCode = (await credentials.otpCodeRetriever()).trim();
      this.keyFp = crypto.randomUUID();
      this.fpr = sha256Hex(this.keyFp + this.did);

      const r666 = await this.postCmd(666, {
        bioAllowed: false,
        otp: otpCode,
        sourceScreen: 2,
      });

      const sub305 = r666.DO?.DO305 ?? {};
      const genSub = sub305.Gen ?? {};
      if (genSub.UAuth !== true) {
        return {
          success: false,
          errorType: ScraperErrorTypes.InvalidPassword,
          errorMessage: String(genSub.Msg ?? 'Max rejected the OTP code'),
        };
      }

      if (genSub.NewSId) {
        this.sid = String(genSub.NewSId);
      }
      this.dlCards = sub305.DLCards ?? [];
      this.loggedIn = true;
      this.emitProgress(ScraperProgressTypes.LoginSuccess);
      return {
        success: true,
        persistentOtpToken: this.serializeDeviceToken(),
      };
    }

    return {
      success: false,
      errorType: ScraperErrorTypes.InvalidPassword,
      errorMessage: msg661 || msg305 || 'Max login failed',
    };
  }

  protected async fetchData(): Promise<ScraperScrapingResult> {
    if (!this.loggedIn) {
      throw new Error('Must login before fetching Max data');
    }

    let cards = this.dlCards;
    if (!cards || cards.length === 0) {
      const r495 = await this.postCmd(495);
      cards = r495.DO?.Pnl?.Cards ?? [];
    }

    const accountsByNum = new Map<string, TransactionsAccount>();
    const cardIndices: string[] = [];
    for (let idx = 0; idx < cards.length; idx += 1) {
      const card = cards[idx];
      if (!card || typeof card !== 'object') {
        continue;
      }
      const cnum = String(card.Number ?? '').trim();
      if (!cnum) {
        continue;
      }
      const cIdx = card.Index !== undefined && card.Index !== null ? String(card.Index) : String(idx);
      cardIndices.push(cIdx);
      const { creditLimit, openToBuy } = parseFrameLimits(card.Balance);
      const balance =
        creditLimit !== undefined && openToBuy !== undefined
          ? normalizeZero(Math.round(-(creditLimit - openToBuy) * 100) / 100)
          : undefined;
      accountsByNum.set(cnum, {
        accountNumber: cnum,
        balance,
        cardFrame: creditLimit,
        txns: [],
      });
    }

    if (accountsByNum.size === 0) {
      return { success: true, accounts: [] };
    }

    const cIndexesStr = cardIndices.length > 0 ? cardIndices.join(',') : '0';
    const futureMonthsToScrape = this.options.futureMonthsToScrape ?? 1;
    const defaultStartMoment = moment().subtract(1, 'years');
    const startMomentLimit = moment().subtract(4, 'years');
    const startDate = this.options.startDate || defaultStartMoment.toDate();
    const startMoment = moment.max(startMomentLimit, moment(startDate));
    const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape);

    const seenTxns = new Map<string, Set<string>>();
    for (const cnum of accountsByNum.keys()) {
      seenTxns.set(cnum, new Set());
    }

    for (const monthMoment of allMonths) {
      const monthStr = monthMoment.format('MMYYYY');
      const r382 = await this.postCmd(382, {
        cIndexes: cIndexesStr,
        cNum: '-1',
        month: monthStr,
        sort: 0,
      });

      const transObj = r382.DO?.Trans ?? {};
      const sections: Array<[MaxApiRawTransaction[] | null | undefined, TransactionStatuses]> = [
        [transObj.ListCycleDate, TransactionStatuses.Completed],
        [transObj.ListImmediate, TransactionStatuses.Completed],
        [transObj.ListForeign, TransactionStatuses.Completed],
        [transObj.ListMoneyPockets, TransactionStatuses.Completed],
        [transObj.ListRefunds, TransactionStatuses.Completed],
        [transObj.ListApprovals, TransactionStatuses.Pending],
      ];

      for (const [items, status] of sections) {
        if (!Array.isArray(items)) {
          continue;
        }
        for (const rawItem of items) {
          if (!rawItem || typeof rawItem !== 'object' || rawItem.Type !== 0) {
            continue;
          }
          const cnum = String(rawItem.CNum ?? '').trim();
          const account = accountsByNum.get(cnum);
          if (!account) {
            continue;
          }
          const txn = mapMaxApiTransaction(rawItem, status, this.options);
          if (!txn) {
            continue;
          }
          const dedupKey = txn.identifier
            ? `${txn.identifier}|${txn.date}|${txn.chargedAmount}|${txn.installments?.number ?? ''}`
            : `no-id|${txn.date}|${txn.chargedAmount}|${txn.description}|${txn.status}|${txn.installments?.number ?? ''}`;
          const seen = seenTxns.get(cnum)!;
          if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            account.txns.push(txn);
          }
        }
      }
    }

    const combineInstallments = Boolean(this.options.combineInstallments);
    const enableDateFilter = this.options.outputData?.enableTransactionsFilterByDate ?? true;

    const accounts = Array.from(accountsByNum.values()).map(account => ({
      ...account,
      txns: prepareTransactions(account.txns, startMoment, combineInstallments, enableDateFilter),
    }));

    return {
      success: true,
      accounts,
    };
  }
}

export default MaxApiScraper;
