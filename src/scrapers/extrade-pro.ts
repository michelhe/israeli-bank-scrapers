import moment from 'moment-timezone';
import { ScraperProgressTypes } from '../definitions';
import { getDebug } from '../helpers/debug';
import { getRawTransaction } from '../helpers/transactions';
import {
  type CashCurrencyBalance,
  type PortfolioHolding,
  type Transaction as ScrapingTransaction,
  TransactionStatuses,
  TransactionTypes,
  type TransactionsAccount,
} from '../transactions';
import { BaseScraper } from './base-scraper';
import { ScraperErrorTypes, createGenericError } from './errors';
import { type ScraperLoginResult, type ScraperScrapingResult } from './interface';

const debug = getDebug('extrade-pro');

const API_BASE_URL = 'https://extradepro.xnes.co.il/api';
const ACCOUNTS_TOP_LIMIT = 80;
const BALANCE_FIELDS = 'EngName,EngSymbol,HebName,HebSymbol,Symbol,ExpirationDate,ItemType,StockType,IsEtf,IsForeign';
const MARKET_META_FIELDS =
  'EngName,EngSymbol,HebName,HebSymbol,Symbol,CurrencyCode,Exchange,ItemType,StockType,IsEtf,IsForeign,LastKnownRate';

type ScraperSpecificCredentials = {
  username: string;
  password: string;
};

type ExtradeException = {
  '-ExceptionType'?: string;
  Message?: string;
};

type ExtradeLoginResponse = {
  Login?: {
    SessionKey?: string;
    '-LastLogin'?: string;
    '-PasswordExpiry'?: string;
  };
  Exception?: ExtradeException;
};

type ExtradeUserAccount = {
  '-key'?: string;
  '-name'?: string;
  '-type'?: string;
  '-nickName'?: string;
};

type ExtradeAccountsResponse = {
  UserAccounts?: {
    UserAccount?: ExtradeUserAccount | ExtradeUserAccount[];
  };
  Exception?: ExtradeException;
};

type ExtradeAccountInitResponse = {
  Init?: {
    SessionKey?: string;
  };
  Exception?: ExtradeException;
};

type ExtradeCashByCurrency = {
  Code?: string;
  Value?: number | string;
};

type ExtradeRawPosition = {
  EquityNumber?: string;
  LastRate?: number | string;
  BaseRate?: number | string;
  MorningNV?: number | string;
  OnlineNV?: number | string;
  OnlineVL?: number | string;
  OnlineNisVL?: number | string;
  AveragePrice?: number | string;
  AveragePriceProfitLoss?: number | string;
  AveragePriceProfitLossNis?: number | string;
  AveragePriceProfitLossPercentage?: number | string;
  OnlinePercentage?: number | string;
  CurrencyCode?: string;
  Group?: string;
};

type ExtradeBalancesResponse = {
  View?: {
    Account?: {
      OnlineValue?: number | string;
      OnlineCash?: number | string;
      MorningValue?: number | string;
      MorningCash?: number | string;
      BalanceCacheDate?: string;
      CurrencyCode?: string;
      OnlineCashByCurrency?: ExtradeCashByCurrency | ExtradeCashByCurrency[];
      AccountPosition?: {
        Balance?: ExtradeRawPosition | ExtradeRawPosition[];
      };
    };
  };
  Exception?: ExtradeException;
};

type ExtradeMarketSecurity = {
  '-Key'?: string;
  EngName?: string;
  EngSymbol?: string;
  HebName?: string;
  HebSymbol?: string;
  Symbol?: string;
  CurrencyCode?: string;
  Exchange?: string;
  ItemType?: string;
  IsForeign?: boolean;
  LastKnownRate?: number | string;
};

type ExtradeMarketPageResponse = {
  Table?: {
    Security?: ExtradeMarketSecurity | ExtradeMarketSecurity[];
  };
  Exception?: ExtradeException;
};

type ExtradeRawTransaction = {
  ActionDate?: string;
  ValidityDate?: string;
  EquityNumber?: string;
  Symbol?: string;
  Name?: string;
  Action?: string;
  NV?: number | string;
  Price?: number | string;
  VL?: number | string;
  NisVL?: number | string;
  CurrencyCode?: string;
  Commission?: number | string;
  CommissionCurrencyCode?: string;
  TaxVL?: number | string;
  ForeignTaxVL?: number | string;
  TaxAbroad?: number | string;
  ForeignCurrencyRate?: number | string;
  BalanceAfterTrade?: number | string;
};

type ExtradeTransactionsResponse = {
  Transactions?: {
    Transaction?: ExtradeRawTransaction | ExtradeRawTransaction[];
  };
  Exception?: ExtradeException;
};

function normalizeArray<T>(val: T | T[] | null | undefined): T[] {
  if (Array.isArray(val)) return val;
  if (val !== null && val !== undefined) return [val];
  return [];
}

function toFiniteNumber(val: unknown): number | undefined {
  if (val === null || val === undefined || val === '') return undefined;
  const num = Number(val);
  if (!Number.isFinite(num)) return undefined;
  return num === 0 ? 0 : num;
}

function normalizeSecurityId(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  const stripped = trimmed.replace(/^0+/, '');
  return stripped || trimmed;
}

function normalizeZero(val: number): number {
  return val === 0 ? 0 : val;
}

function isOutflowAction(action: string): boolean {
  const normalized = action.trim().toLowerCase();
  return (
    normalized.startsWith('ק/') ||
    normalized.startsWith('מש/') ||
    normalized.includes('קניה') ||
    normalized.includes('קנייה') ||
    normalized.includes('משיכ') ||
    normalized.includes('עמל') ||
    normalized === 'action_buy' ||
    normalized === 'buy' ||
    normalized === 'withdrawal' ||
    normalized === 'fee'
  );
}

function parseExtradeDate(raw: string | undefined): moment.Moment | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const strictDmy = moment.tz(trimmed, 'DD/MM/YYYY', true, 'Asia/Jerusalem');
  if (strictDmy.isValid()) {
    return strictDmy;
  }

  const fallback = moment.tz(trimmed, ['YYYY-MM-DD', moment.ISO_8601], 'Asia/Jerusalem');
  return fallback.isValid() ? fallback : null;
}

function mapLoginException(exception?: ExtradeException): ScraperLoginResult {
  const excType = exception?.['-ExceptionType'] || '';
  const message = exception?.Message || 'eXtrade Pro rejected the login credentials';

  if (excType === 'PasswordExpiredException') {
    return {
      success: false,
      errorType: ScraperErrorTypes.ChangePassword,
      errorMessage: message,
    };
  }

  if (
    excType === 'UserBlockedException' ||
    excType === 'UserDisabledException' ||
    excType === 'UserPasswordExpiredMustContactSupportException'
  ) {
    return {
      success: false,
      errorType: ScraperErrorTypes.AccountBlocked,
      errorMessage: message,
    };
  }

  return {
    success: false,
    errorType: ScraperErrorTypes.InvalidPassword,
    errorMessage: message,
  };
}

export default class ExtradeProScraper extends BaseScraper<ScraperSpecificCredentials> {
  private sessionKey?: string;

  private async requestJson<T>(
    path: string,
    options: { method?: 'GET' | 'POST'; body?: unknown; withSession?: boolean } = {},
  ): Promise<{ status: number; data: T }> {
    const method = options.method || 'GET';
    const withSession = options.withSession ?? true;
    const url = `${API_BASE_URL}/${path.replace(/^\//, '')}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (withSession && this.sessionKey) {
      headers.session = this.sessionKey;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    const text = await response.text();
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      throw new Error(
        `sending a request to the institute server returned with status code ${response.status} and a non-JSON body, url: ${url}`,
      );
    }

    return { status: response.status, data };
  }

  async login(credentials: ScraperSpecificCredentials): Promise<ScraperLoginResult> {
    this.emitProgress(ScraperProgressTypes.LoggingIn);

    const username = (credentials.username || '').trim();
    const password = credentials.password || '';
    if (!username || !password) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: 'Username and password are required for eXtrade Pro',
      };
    }

    debug('Logging into eXtrade Pro REST API');
    const { status, data } = await this.requestJson<ExtradeLoginResponse>('v2/json2/login', {
      method: 'POST',
      withSession: false,
      body: {
        Login: {
          User: username,
          Password: password,
        },
      },
    });

    if (data?.Exception) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return mapLoginException(data.Exception);
    }

    const sessionKey = data?.Login?.SessionKey;
    if (status !== 200 || !sessionKey) {
      this.emitProgress(ScraperProgressTypes.LoginFailed);
      return {
        success: false,
        errorType: ScraperErrorTypes.InvalidPassword,
        errorMessage: `eXtrade Pro login failed with HTTP status ${status}`,
      };
    }

    this.sessionKey = sessionKey;
    this.emitProgress(ScraperProgressTypes.LoginSuccess);
    return { success: true };
  }

  private async fetchSecurityMetadata(securityIds: string[]): Promise<Map<string, ExtradeMarketSecurity>> {
    const map = new Map<string, ExtradeMarketSecurity>();
    if (securityIds.length === 0) {
      return map;
    }

    try {
      const path = `v2/json2/market/table/page?securities=${encodeURIComponent(securityIds.join(','))}&fields=${MARKET_META_FIELDS}`;
      const { status, data } = await this.requestJson<ExtradeMarketPageResponse>(path);
      if (status !== 200 || data?.Exception) {
        debug(`Security metadata lookup skipped (status=${status})`);
        return map;
      }

      for (const sec of normalizeArray(data?.Table?.Security)) {
        const key = normalizeSecurityId(sec['-Key']);
        if (key) {
          map.set(key, sec);
        }
      }
    } catch (e) {
      debug(`Failed to fetch eXtrade Pro security metadata: ${(e as Error).message}`);
    }

    return map;
  }

  private mapHolding(pos: ExtradeRawPosition, meta?: ExtradeMarketSecurity): PortfolioHolding {
    const securityId = normalizeSecurityId(pos.EquityNumber);
    const symbol = meta?.EngSymbol || meta?.Symbol || meta?.HebSymbol || undefined;
    const engName = meta?.EngName?.trim();
    const hebName = meta?.HebName?.trim();
    const name = engName || hebName || securityId;

    return {
      securityId,
      ...(symbol ? { symbol } : {}),
      name,
      ...(hebName ? { hebrewName: hebName } : {}),
      quantity: toFiniteNumber(pos.OnlineNV) ?? 0,
      ...(toFiniteNumber(pos.LastRate) !== undefined || toFiniteNumber(meta?.LastKnownRate) !== undefined
        ? { price: toFiniteNumber(pos.LastRate) ?? toFiniteNumber(meta?.LastKnownRate) }
        : {}),
      ...(toFiniteNumber(pos.AveragePrice) !== undefined ? { averagePrice: toFiniteNumber(pos.AveragePrice) } : {}),
      ...(toFiniteNumber(pos.OnlineVL) !== undefined ? { marketValue: toFiniteNumber(pos.OnlineVL) } : {}),
      ...(toFiniteNumber(pos.OnlineNisVL) !== undefined ? { marketValueIls: toFiniteNumber(pos.OnlineNisVL) } : {}),
      ...(toFiniteNumber(pos.AveragePriceProfitLoss) !== undefined
        ? { profitLoss: toFiniteNumber(pos.AveragePriceProfitLoss) }
        : {}),
      ...(toFiniteNumber(pos.AveragePriceProfitLossNis) !== undefined
        ? { profitLossIls: toFiniteNumber(pos.AveragePriceProfitLossNis) }
        : {}),
      ...(toFiniteNumber(pos.AveragePriceProfitLossPercentage) !== undefined
        ? { profitLossPercent: toFiniteNumber(pos.AveragePriceProfitLossPercentage) }
        : {}),
      ...(toFiniteNumber(pos.OnlinePercentage) !== undefined
        ? { weightPercent: toFiniteNumber(pos.OnlinePercentage) }
        : {}),
      ...(pos.CurrencyCode || meta?.CurrencyCode ? { currency: pos.CurrencyCode || meta?.CurrencyCode } : {}),
      ...(meta?.Exchange ? { exchange: meta.Exchange } : {}),
      ...(meta?.ItemType || pos.Group ? { assetType: meta?.ItemType || pos.Group } : {}),
      ...(typeof meta?.IsForeign === 'boolean' ? { isForeign: meta.IsForeign } : {}),
    };
  }

  private mapTransaction(raw: ExtradeRawTransaction): ScrapingTransaction | null {
    const actionDate = parseExtradeDate(raw.ActionDate);
    if (!actionDate) {
      return null;
    }
    const validityDate = parseExtradeDate(raw.ValidityDate) || actionDate;

    const action = (raw.Action || '').trim();
    const name = (raw.Name || '').trim();
    const symbol = (raw.Symbol || '').trim();
    const securityId = normalizeSecurityId(raw.EquityNumber);
    const currency = (raw.CurrencyCode || '').trim() || 'ILS';

    const rawVl = toFiniteNumber(raw.VL);
    const rawNisVl = toFiniteNumber(raw.NisVL);
    const signFactor = isOutflowAction(action) ? -1 : 1;

    const originalAmount = normalizeZero((rawVl ?? rawNisVl ?? 0) * signFactor);
    const chargedAmount = normalizeZero((rawNisVl ?? rawVl ?? 0) * signFactor);

    let description = name;
    if (action && name) {
      description = `${action} - ${name}`;
    } else if (action) {
      description = action;
    } else if (symbol) {
      description = symbol;
    } else if (securityId) {
      description = securityId;
    }

    const memoParts: string[] = [];
    if (symbol) memoParts.push(`symbol=${symbol}`);
    if (securityId) memoParts.push(`eq=${securityId}`);
    const qty = toFiniteNumber(raw.NV);
    const price = toFiniteNumber(raw.Price);
    if (qty !== undefined && qty !== 0) {
      if (price !== undefined && price !== 0) {
        memoParts.push(`qty=${qty} @ ${price}`);
      } else {
        memoParts.push(`qty=${qty}`);
      }
    }
    const commission = toFiniteNumber(raw.Commission);
    if (commission !== undefined && commission !== 0) {
      const commCcy = (raw.CommissionCurrencyCode || currency).trim();
      memoParts.push(`commission=${commission} ${commCcy}`);
    }
    const taxIls = toFiniteNumber(raw.TaxVL);
    if (taxIls !== undefined && taxIls !== 0) {
      memoParts.push(`tax=${taxIls} ILS`);
    }
    const taxAbroad = toFiniteNumber(raw.TaxAbroad);
    if (taxAbroad !== undefined && taxAbroad !== 0) {
      memoParts.push(`taxAbroad=${taxAbroad}`);
    }

    const txn: ScrapingTransaction = {
      type: TransactionTypes.Normal,
      date: `${actionDate.format('YYYY-MM-DD')}T00:00:00.000Z`,
      processedDate: `${validityDate.format('YYYY-MM-DD')}T00:00:00.000Z`,
      originalAmount,
      originalCurrency: currency,
      chargedAmount,
      chargedCurrency: 'ILS',
      description,
      ...(memoParts.length > 0 ? { memo: memoParts.join(' | ') } : {}),
      ...(action ? { category: action } : {}),
      status: TransactionStatuses.Completed,
    };

    if (this.options?.includeRawTransaction) {
      txn.rawTransaction = getRawTransaction(raw);
    }

    return txn;
  }

  private async fetchAccount(
    accountKey: string,
    startMoment: moment.Moment,
    endMoment: moment.Moment,
  ): Promise<TransactionsAccount> {
    debug(`Initializing eXtrade Pro account ${accountKey}`);
    const { status: initStatus, data: initData } = await this.requestJson<ExtradeAccountInitResponse>(
      `v2/json2/account/init?account=${encodeURIComponent(accountKey)}`,
      { method: 'POST' },
    );
    if (initStatus !== 200 || initData?.Exception) {
      throw new Error(initData?.Exception?.Message || `Failed to initialize eXtrade Pro account (HTTP ${initStatus})`);
    }
    if (initData?.Init?.SessionKey) {
      this.sessionKey = initData.Init.SessionKey;
    }

    debug(`Fetching eXtrade Pro balances for account ${accountKey}`);
    const balancesPath = `v2/json2/account/view/balances?account=${encodeURIComponent(accountKey)}&fields=${BALANCE_FIELDS}&currency=ILS`;
    const { status: balStatus, data: balData } = await this.requestJson<ExtradeBalancesResponse>(balancesPath);
    if (balStatus !== 200 || balData?.Exception) {
      throw new Error(balData?.Exception?.Message || `Failed to fetch eXtrade Pro balances (HTTP ${balStatus})`);
    }

    const acctView = balData?.View?.Account;
    const balance = toFiniteNumber(acctView?.OnlineValue) ?? toFiniteNumber(acctView?.MorningValue);
    const cashBalance = toFiniteNumber(acctView?.OnlineCash) ?? toFiniteNumber(acctView?.MorningCash);
    const currency = acctView?.CurrencyCode || 'ILS';
    const balanceDate = typeof acctView?.BalanceCacheDate === 'string' ? acctView.BalanceCacheDate : undefined;

    const cashByCurrency: CashCurrencyBalance[] = [];
    for (const entry of normalizeArray(acctView?.OnlineCashByCurrency)) {
      const code = entry.Code?.trim();
      const amount = toFiniteNumber(entry.Value);
      if (code && amount !== undefined) {
        cashByCurrency.push({ currency: code, amount });
      }
    }

    const activePositions = normalizeArray(acctView?.AccountPosition?.Balance).filter(pos => {
      const onlineNv = toFiniteNumber(pos.OnlineNV) ?? 0;
      const morningNv = toFiniteNumber(pos.MorningNV) ?? 0;
      const onlineNisVl = toFiniteNumber(pos.OnlineNisVL) ?? 0;
      return onlineNv !== 0 || morningNv !== 0 || onlineNisVl !== 0;
    });

    const securityIds = [...new Set(activePositions.map(p => normalizeSecurityId(p.EquityNumber)).filter(Boolean))];
    const metaById = await this.fetchSecurityMetadata(securityIds);
    const holdings = activePositions.map(pos =>
      this.mapHolding(pos, metaById.get(normalizeSecurityId(pos.EquityNumber))),
    );

    debug(`Fetching eXtrade Pro transactions for account ${accountKey}`);
    const fromDateStr = startMoment.format('DDMMYYYY');
    const toDateStr = endMoment.format('DDMMYYYY');
    const txnsPath = `v2/json2/account/transactions?account=${encodeURIComponent(accountKey)}&fromDate=${fromDateStr}&toDate=${toDateStr}`;
    const { status: txnStatus, data: txnData } = await this.requestJson<ExtradeTransactionsResponse>(txnsPath);
    if (txnStatus !== 200 || txnData?.Exception) {
      throw new Error(txnData?.Exception?.Message || `Failed to fetch eXtrade Pro transactions (HTTP ${txnStatus})`);
    }

    const filterByDate = this.options.outputData?.enableTransactionsFilterByDate !== false;
    const startDateKey = startMoment.format('YYYY-MM-DD');
    const txns: ScrapingTransaction[] = [];

    for (const rawTxn of normalizeArray(txnData?.Transactions?.Transaction)) {
      const mapped = this.mapTransaction(rawTxn);
      if (!mapped) continue;
      if (filterByDate && mapped.date.slice(0, 10) < startDateKey) {
        continue;
      }
      txns.push(mapped);
    }

    txns.sort((a, b) => new Date(a.date).valueOf() - new Date(b.date).valueOf());

    return {
      accountNumber: accountKey,
      balance,
      ...(balanceDate ? { balanceDate } : {}),
      currency,
      ...(cashBalance !== undefined ? { cashBalance } : {}),
      ...(cashByCurrency.length > 0 ? { cashByCurrency } : {}),
      holdings,
      txns,
    };
  }

  async fetchData(): Promise<ScraperScrapingResult> {
    if (!this.sessionKey) {
      return createGenericError('login() was not called');
    }

    const defaultStartMoment = moment().subtract(1, 'years').add(1, 'day');
    const startMoment = this.options.startDate ? moment(this.options.startDate) : defaultStartMoment;
    const endMoment = moment();

    debug('Fetching eXtrade Pro user accounts');
    const { status, data } = await this.requestJson<ExtradeAccountsResponse>(
      `v2/json2/accounts?top=${ACCOUNTS_TOP_LIMIT}&search=`,
    );
    if (status !== 200 || data?.Exception) {
      return createGenericError(data?.Exception?.Message || `Failed to fetch eXtrade Pro accounts (HTTP ${status})`);
    }

    const rawAccounts = normalizeArray(data?.UserAccounts?.UserAccount);
    const accounts: TransactionsAccount[] = [];

    for (const rawAccount of rawAccounts) {
      const key = (rawAccount['-key'] || '').trim();
      if (!key) continue;
      const scraped = await this.fetchAccount(key, startMoment, endMoment);
      accounts.push(scraped);
    }

    return {
      success: true,
      accounts,
    };
  }
}
