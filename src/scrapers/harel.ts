import { type CookieData, type Frame, type HTTPResponse, type Page } from 'puppeteer';
import { ScraperProgressTypes } from '../definitions';
import { getDebug } from '../helpers/debug';
import {
  type PensionDetails,
  type PensionInvestmentTrack,
  type Transaction,
  TransactionStatuses,
  TransactionTypes,
  type TransactionsAccount,
} from '../transactions';
import { BaseScraperWithBrowser } from './base-scraper-with-browser';
import { ScraperErrorTypes, createGenericError } from './errors';
import { type ScraperLoginResult, type ScraperScrapingResult } from './interface';

const debug = getDebug('harel');

const LOGIN_URL = 'https://www.harel-group.co.il/Pages/login-Page/Login.aspx';
const PRODUCTS_URL = 'https://www.harel-group.co.il/personal-info/my-harel/Pages/client-view.aspx';
const PENSION_LOBBY_URL = 'https://www.harel-group.co.il/personal-info/pension/Pages/lobby-pension.aspx';
const STUDY_FUNDS_LOBBY_URL = 'https://www.harel-group.co.il/personal-info/study-funds/Pages/lobby-study-funds.aspx';
const PENSION_DETAIL_BASE_URL =
  'https://www.harel-group.co.il/personal-info/pension/Pages/reports/pension-fund.aspx?FilterParams=policySubjectId|';
const STUDY_FUND_DETAIL_BASE_URL =
  'https://www.harel-group.co.il/personal-info/study-funds/Pages/reports/study-funds-policy-details.aspx?FilterParams=policySubjectId|';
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

export type HarelXmlRow = Record<string, string>;
export type HarelXmlTables = Record<string, HarelXmlRow[]>;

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

export function decodeXmlEntities(raw: string): string {
  return (raw || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function parseHarelXmlRows(xml: string): HarelXmlRow[] {
  const rows: HarelXmlRow[] = [];
  for (const match of (xml || '').matchAll(/<Row\b([^>]*)\/>/g)) {
    const row: HarelXmlRow = {};
    for (const attr of match[1].matchAll(/(\w+)="([^"]*)"/g)) {
      row[attr[1]] = decodeXmlEntities(attr[2]).trim();
    }
    if (Object.keys(row).length > 0) {
      rows.push(row);
    }
  }
  return rows;
}

export function parseHarelNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[₪%\s,]/g, '').trim();
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return undefined;
  return Math.round(num * 10000) / 10000;
}

function roundMoney(value?: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.round(value * 100) / 100;
}

export function parseHarelDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // YYYY-MM-DD or YYYY-MM-DD HH:MM:SS
  const isoMatch = trimmed.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  // DD.MM.YYYY or DD/MM/YYYY (including "המידע נכון לתאריך: 01.11.2026")
  const dmyMatch = trimmed.match(/(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    return `${dmyMatch[3]}-${month}-${day}`;
  }

  // MM/YYYY (e.g. pension deposit TAARICH_ERECH / TAARICH_TOKEF)
  const myMatch = trimmed.match(/^(\d{1,2})[./](\d{4})$/);
  if (myMatch) {
    const month = myMatch[1].padStart(2, '0');
    return `${myMatch[2]}-${month}-01`;
  }

  return undefined;
}

function nonEmpty(val?: string): string | undefined {
  const t = (val || '').replace(/\s+/g, ' ').trim();
  return t.length > 0 ? t : undefined;
}

function buildDepositTransactions(accountKey: string, depositRows: HarelXmlRow[], category: string): Transaction[] {
  const txns: Transaction[] = [];
  for (const row of depositRows) {
    const total = roundMoney(parseHarelNumber(row.TOTAL_HAFKADOT));
    if (total === undefined || total === 0) continue;

    const valueDate = parseHarelDate(row.TAARICH_ERECH) || parseHarelDate(row.TAARICH_TOKEF);
    if (!valueDate) continue;

    const salaryMonthRaw = nonEmpty(row.TAARICH_TOKEF);
    const salaryMonth =
      salaryMonthRaw && /^\d{1,2}\/\d{4}$/.test(salaryMonthRaw)
        ? salaryMonthRaw
        : parseHarelDate(salaryMonthRaw)?.slice(0, 7);
    const employer = nonEmpty(row.SHEM_MAAVID_MESHALEM);
    const empAmt = roundMoney(parseHarelNumber(row.TOTAL_HAFKADOT_OVED));
    const erAmt = roundMoney(parseHarelNumber(row.TOTAL_HAFKADOT_MAAVID));
    const sevAmt = roundMoney(parseHarelNumber(row.TOTAL_HAFKADOT_PITZUIM));

    const memoParts: string[] = [];
    if (salaryMonth) memoParts.push(`משכורת ${salaryMonth}`);
    if (empAmt !== undefined && empAmt !== 0) memoParts.push(`עובד: ${empAmt} ₪`);
    if (erAmt !== undefined && erAmt !== 0) memoParts.push(`מעסיק: ${erAmt} ₪`);
    if (sevAmt !== undefined && sevAmt !== 0) memoParts.push(`פיצויים: ${sevAmt} ₪`);

    const isoDate = `${valueDate}T00:00:00.000Z`;
    txns.push({
      type: TransactionTypes.Normal,
      identifier: `harel-dep-${accountKey}-${valueDate}-${salaryMonth || 'na'}-${total}`,
      date: isoDate,
      processedDate: isoDate,
      originalAmount: total,
      originalCurrency: 'ILS',
      chargedAmount: total,
      chargedCurrency: 'ILS',
      description: employer ? `הפקדה - ${employer}` : 'הפקדה',
      memo: memoParts.length > 0 ? memoParts.join(' | ') : undefined,
      category,
      status: TransactionStatuses.Completed,
    });
  }
  return txns;
}

function buildInvestmentTracks(
  trackRows: HarelXmlRow[],
  yieldRows: HarelXmlRow[],
): PensionInvestmentTrack[] | undefined {
  const yieldByKey = new Map<string, number>();
  for (const yr of yieldRows) {
    const pct = parseHarelNumber(yr.TSUA);
    if (pct === undefined) continue;
    const code = nonEmpty(yr.KOD_MASLUL_OTZAR) || nonEmpty(yr.KOD_MASLUL_HASKAA_OTZAR);
    const name = nonEmpty(yr.SHEM_MASLUL) || nonEmpty(yr.TEUR_MASLUL_HASHKAA);
    if (code) yieldByKey.set(`code:${code}`, pct);
    if (name) yieldByKey.set(`name:${name}`, pct);
  }

  const tracks: PensionInvestmentTrack[] = [];
  for (const row of trackRows) {
    const name = nonEmpty(row.SHEM_MASLUL);
    if (!name) continue;
    const code = nonEmpty(row.KOD_MASLUL_OTZAR);
    const balance = roundMoney(parseHarelNumber(row.ITRA));
    const allocationPercent = parseHarelNumber(row.AHUZ_ITRA);
    const expectedAnnualCostPercent = parseHarelNumber(
      row.Achuz_Alut_Shnatit_Zfuya || row.Achuz_Alut_Shnatit_Zfuya_For_Report,
    );
    const ytdYieldPercent = (code ? yieldByKey.get(`code:${code}`) : undefined) ?? yieldByKey.get(`name:${name}`);

    const track: PensionInvestmentTrack = {
      name,
      ...(code ? { code } : {}),
      ...(balance !== undefined ? { balance } : {}),
      ...(allocationPercent !== undefined ? { allocationPercent } : {}),
      ...(ytdYieldPercent !== undefined ? { ytdYieldPercent } : {}),
      ...(expectedAnnualCostPercent !== undefined ? { expectedAnnualCostPercent } : {}),
    };
    tracks.push(track);
  }

  return tracks.length > 0 ? tracks : undefined;
}

export function buildHarelPensionAccount(
  lobbyRow: HarelXmlRow,
  detailTables: HarelXmlTables,
): TransactionsAccount | null {
  const d2 = detailTables['2']?.[0] || {};
  const d8 = detailTables['8']?.[0] || {};
  const sugKeren = nonEmpty(d2.SUG_KEREN) || nonEmpty(lobbyRow.SUG_KEREN);
  const fundName = nonEmpty(lobbyRow.SHEM_KEREN) || 'קרן פנסיה הראל';
  const balance = roundMoney(parseHarelNumber(d2.ITRA_SGIRA) ?? parseHarelNumber(lobbyRow.PIDYON_TOTAL));
  if (balance === undefined) return null;

  const accountNumber = sugKeren ? `pension-${sugKeren}` : `pension:${fundName}`;
  const investmentTracks = buildInvestmentTracks(detailTables['9'] || [], detailTables['15'] || []);
  const txns = buildDepositTransactions(accountNumber, detailTables['5'] || [], 'הפקדה פנסיונית');

  const pensionDetails: PensionDetails = {
    ...(sugKeren ? { policyNumber: sugKeren } : {}),
    fundName,
    ...(nonEmpty(d2.MISPAR_BA_OTZAR || lobbyRow.MISPAR_BA_OTZAR)
      ? { treasuryCode: nonEmpty(d2.MISPAR_BA_OTZAR || lobbyRow.MISPAR_BA_OTZAR) }
      : {}),
    ...(nonEmpty(d2.TEUR_STATUS_BITUACH_NOCHEHI || lobbyRow.TEUR_STATUS_BITUACH_NOCHEHI)
      ? { status: nonEmpty(d2.TEUR_STATUS_BITUACH_NOCHEHI || lobbyRow.TEUR_STATUS_BITUACH_NOCHEHI) }
      : {}),
    ...(nonEmpty(d2.TEUR_STATUS_SACHIR_ATZMAI || lobbyRow.TEUR_STATUS_SACHIR_ATZMAI)
      ? { employmentStatus: nonEmpty(d2.TEUR_STATUS_SACHIR_ATZMAI || lobbyRow.TEUR_STATUS_SACHIR_ATZMAI) }
      : {}),
    ...(nonEmpty(d2.SHEM_MIFAL || lobbyRow.SHEM_MIFAL)
      ? { employerName: nonEmpty(d2.SHEM_MIFAL || lobbyRow.SHEM_MIFAL) }
      : {}),
    ...(parseHarelDate(d2.TAARICH_HITZTARFUT_LE_TSUA)
      ? { openingDate: parseHarelDate(d2.TAARICH_HITZTARFUT_LE_TSUA) }
      : {}),
    ...(parseHarelDate(d8.Nahonut_Date) ? { asOfDate: parseHarelDate(d8.Nahonut_Date) } : {}),
    ...(parseHarelNumber(d2.AHUZ_DMEI_NIHUL_HAFKADOT) !== undefined
      ? { managementFeeDepositPercent: parseHarelNumber(d2.AHUZ_DMEI_NIHUL_HAFKADOT) }
      : {}),
    ...(parseHarelNumber(d2.AHUZ_DMEI_NIHUL_ITRA) !== undefined
      ? { managementFeeAccumulationPercent: parseHarelNumber(d2.AHUZ_DMEI_NIHUL_ITRA) }
      : {}),
    ...(parseHarelNumber(lobbyRow.TSUA_ISHIT) !== undefined
      ? { personalYieldPercent: parseHarelNumber(lobbyRow.TSUA_ISHIT) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.ITRA_LETHILAT_SHANA)) !== undefined
      ? { ytdStartBalance: roundMoney(parseHarelNumber(d2.ITRA_LETHILAT_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.SAX_HAFKADOT_SHANA)) !== undefined
      ? { ytdDeposits: roundMoney(parseHarelNumber(d2.SAX_HAFKADOT_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.SAX_REVAHIM_SHANA ?? lobbyRow.SAX_REVAHIM_SHANA)) !== undefined
      ? { ytdProfit: roundMoney(parseHarelNumber(d2.SAX_REVAHIM_SHANA ?? lobbyRow.SAX_REVAHIM_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.SAX_DMEI_NIHUL_SHANA)) !== undefined
      ? { ytdManagementFees: roundMoney(parseHarelNumber(d2.SAX_DMEI_NIHUL_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.ALUT_KISUI_BITUHI_SHANA)) !== undefined
      ? { ytdInsuranceCost: roundMoney(parseHarelNumber(d2.ALUT_KISUI_BITUHI_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_OVED)) !== undefined
      ? { employeeBalance: roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_OVED)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_MAAVID)) !== undefined
      ? { employerBalance: roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_MAAVID)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_PITZUIM)) !== undefined
      ? { severanceBalance: roundMoney(parseHarelNumber(d2.ITRA_SGIRA_SHANA_PITZUIM)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.OMDAN_PENSIA_ZIKNA ?? lobbyRow.OMDAN_PENSIA_ZIKNA)) !== undefined
      ? { projectedMonthlyPension: roundMoney(parseHarelNumber(d2.OMDAN_PENSIA_ZIKNA ?? lobbyRow.OMDAN_PENSIA_ZIKNA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.PENSIA_NECHUT ?? lobbyRow.PENSIA_NECHUT)) !== undefined
      ? { disabilityPension: roundMoney(parseHarelNumber(d2.PENSIA_NECHUT ?? lobbyRow.PENSIA_NECHUT)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.PENSIA_SHEERIM_ALMANA ?? lobbyRow.PENSIA_SHEERIM_ALMANA)) !== undefined
      ? {
          survivorSpousePension: roundMoney(
            parseHarelNumber(d2.PENSIA_SHEERIM_ALMANA ?? lobbyRow.PENSIA_SHEERIM_ALMANA),
          ),
        }
      : {}),
    ...(roundMoney(parseHarelNumber(d2.PENSIA_SHEERIM_ITOM ?? lobbyRow.PENSIA_SHEERIM_ITOM)) !== undefined
      ? { survivorChildPension: roundMoney(parseHarelNumber(d2.PENSIA_SHEERIM_ITOM ?? lobbyRow.PENSIA_SHEERIM_ITOM)) }
      : {}),
    ...(parseHarelNumber(d2.GIL_PRISHA) !== undefined
      ? { retirementAge: Math.round(parseHarelNumber(d2.GIL_PRISHA)!) }
      : {}),
    ...(nonEmpty(d2.TEUR_MASLUL_BITUACH_NOCHEHI) ? { insuranceTrack: nonEmpty(d2.TEUR_MASLUL_BITUACH_NOCHEHI) } : {}),
    ...(investmentTracks ? { investmentTracks } : {}),
  };

  return {
    accountNumber,
    label: fundName,
    productType: 'pension',
    balance,
    currency: 'ILS',
    pensionDetails,
    txns,
  };
}

export function buildHarelStudyFundAccount(
  lobbyRow: HarelXmlRow,
  detailTables: HarelXmlTables,
  disambiguateWithEmployer: boolean,
): TransactionsAccount | null {
  const d2 = detailTables['2']?.[0] || lobbyRow;
  const d3 = detailTables['3']?.[0] || {};
  const d10 = detailTables['10']?.[0] || {};
  const d11 = detailTables['11']?.[0] || {};

  const heshbon = nonEmpty(d2.Mispar_heshbon || lobbyRow.Mispar_heshbon);
  const fundName =
    nonEmpty(d2.SHEM_KUPAT_HISACHON || lobbyRow.SHEM_KUPAT_HISACHON) ||
    nonEmpty(d2.SHEM_KEREN || lobbyRow.SHEM_KEREN) ||
    'קרן השתלמות הראל';
  const employerName = nonEmpty(d2.SHEM_MIFAL || lobbyRow.SHEM_MIFAL);
  const balance = roundMoney(
    parseHarelNumber(d10.ITRA_SGIRA) ?? parseHarelNumber(d2.ITRA_SGIRA) ?? parseHarelNumber(lobbyRow.ITRA_SGIRA),
  );
  if (balance === undefined) return null;

  const accountNumber = heshbon || `study:${fundName}`;
  const label = disambiguateWithEmployer && employerName ? `${fundName} (${employerName})` : fundName;
  const productType =
    classifyPensionProduct(fundName) === 'savings' ? 'keren_hishtalmut' : classifyPensionProduct(fundName);
  const investmentTracks = buildInvestmentTracks(detailTables['5'] || [], detailTables['13'] || []);
  const txns = buildDepositTransactions(accountNumber, detailTables['4'] || [], 'הפקדה לקרן השתלמות');

  const pensionDetails: PensionDetails = {
    ...(heshbon ? { policyNumber: heshbon } : {}),
    fundName,
    ...(nonEmpty(d2.Kod_Kupa_Otzar || d2.kod_Kupa_Otzar || lobbyRow.Kod_Kupa_Otzar)
      ? { treasuryCode: nonEmpty(d2.Kod_Kupa_Otzar || d2.kod_Kupa_Otzar || lobbyRow.Kod_Kupa_Otzar) }
      : {}),
    ...(nonEmpty(d2.TEUR_STATUS_BITUACH_mekutzar || lobbyRow.TEUR_STATUS_BITUACH_mekutzar)
      ? { status: nonEmpty(d2.TEUR_STATUS_BITUACH_mekutzar || lobbyRow.TEUR_STATUS_BITUACH_mekutzar) }
      : {}),
    ...(nonEmpty(d2.TEUR_STATUS_SACHIR_ATZMAI || lobbyRow.TEUR_STATUS_SACHIR_ATZMAI)
      ? { employmentStatus: nonEmpty(d2.TEUR_STATUS_SACHIR_ATZMAI || lobbyRow.TEUR_STATUS_SACHIR_ATZMAI) }
      : {}),
    ...(employerName ? { employerName } : {}),
    ...(parseHarelDate(d2.Taarich_pticha || lobbyRow.Taarich_pticha)
      ? { openingDate: parseHarelDate(d2.Taarich_pticha || lobbyRow.Taarich_pticha) }
      : {}),
    ...(parseHarelDate(d3.TAARICH_NEZILUT) ? { liquidityDate: parseHarelDate(d3.TAARICH_NEZILUT) } : {}),
    ...(nonEmpty(d3.TEUR_MAAMAD_NEZILUT) ? { liquidityStatus: nonEmpty(d3.TEUR_MAAMAD_NEZILUT) } : {}),
    ...(parseHarelDate(d11.Nahonut_Date) ? { asOfDate: parseHarelDate(d11.Nahonut_Date) } : {}),
    ...(parseHarelNumber(d2.AHUZ_DMEI_NIHUL_HAFKADOT ?? lobbyRow.AHUZ_DMEI_NIHUL_HAFKADOT) !== undefined
      ? {
          managementFeeDepositPercent: parseHarelNumber(
            d2.AHUZ_DMEI_NIHUL_HAFKADOT ?? lobbyRow.AHUZ_DMEI_NIHUL_HAFKADOT,
          ),
        }
      : {}),
    ...(parseHarelNumber(d2.AHUZ_DMEI_NIHUL_ITRA ?? lobbyRow.AHUZ_DMEI_NIHUL_ITRA) !== undefined
      ? { managementFeeAccumulationPercent: parseHarelNumber(d2.AHUZ_DMEI_NIHUL_ITRA ?? lobbyRow.AHUZ_DMEI_NIHUL_ITRA) }
      : {}),
    ...(parseHarelNumber(d2.TSUA_ISHIT ?? lobbyRow.TSUA_ISHIT) !== undefined
      ? { personalYieldPercent: parseHarelNumber(d2.TSUA_ISHIT ?? lobbyRow.TSUA_ISHIT) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.ITRA_LETHILAT_SHANA)) !== undefined
      ? { ytdStartBalance: roundMoney(parseHarelNumber(d10.ITRA_LETHILAT_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.SAX_HAFKADOT_SHANA)) !== undefined
      ? { ytdDeposits: roundMoney(parseHarelNumber(d10.SAX_HAFKADOT_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.SAX_REVAHIM_SHANA)) !== undefined
      ? { ytdProfit: roundMoney(parseHarelNumber(d10.SAX_REVAHIM_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.SAX_DMEI_NIHUL_SHANA)) !== undefined
      ? { ytdManagementFees: roundMoney(parseHarelNumber(d10.SAX_DMEI_NIHUL_SHANA)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_OVED ?? d2.ITRA_SGIRA_SHANA_OVED)) !== undefined
      ? { employeeBalance: roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_OVED ?? d2.ITRA_SGIRA_SHANA_OVED)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_MAAVID ?? d2.ITRA_SGIRA_SHANA_MAAVID)) !== undefined
      ? { employerBalance: roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_MAAVID ?? d2.ITRA_SGIRA_SHANA_MAAVID)) }
      : {}),
    ...(roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_PITZUIM ?? d2.ITRA_SGIRA_SHANA_PITZUIM)) !== undefined
      ? { severanceBalance: roundMoney(parseHarelNumber(d10.ITRA_SGIRA_SHANA_PITZUIM ?? d2.ITRA_SGIRA_SHANA_PITZUIM)) }
      : {}),
    ...(investmentTracks ? { investmentTracks } : {}),
  };

  return {
    accountNumber,
    label,
    productType,
    balance,
    currency: 'ILS',
    pensionDetails,
    txns,
  };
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

export function extractAmountFromHarelTileText(text: string, minBareAmount = 1000): number | null {
  const withoutDates = (text || '').replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ');

  // 1. Prefer numbers explicitly anchored to the shekel symbol (₪) so policy/account IDs never win.
  const shekelAmounts: number[] = [];
  const shekelRe = /(?:₪\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*₪)/g;
  for (const match of withoutDates.matchAll(shekelRe)) {
    const raw = (match[1] || match[2] || '').replace(/,/g, '');
    const value = parseFloat(raw);
    if (Number.isFinite(value) && value >= 1) {
      shekelAmounts.push(value);
    }
  }
  if (shekelAmounts.length > 0) {
    return Math.max(...shekelAmounts);
  }

  // 2. Fallback: comma-formatted or decimal currency figures, skipping bare 7+ digit policy IDs.
  let largest = 0;
  for (const match of withoutDates.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b|\b\d{4,6}(?:\.\d{1,2})\b/g) || []) {
    const value = parseFloat(match.replace(/,/g, ''));
    if (Number.isFinite(value) && value >= minBareAmount && value > largest) {
      largest = value;
    }
  }
  return largest >= minBareAmount ? largest : null;
}

function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.split('?')[0].slice(0, 120);
  }
}

async function dismissModalsInFrame(frame: Frame): Promise<boolean> {
  try {
    return await frame.evaluate(labels => {
      const norm = (s: string) => (s || '').replace(/\s+/g, ' ').trim();
      const off = (n: Element) =>
        Boolean((n as HTMLButtonElement).disabled) || n.getAttribute('aria-disabled') === 'true';

      const modalRoots = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], dialog, [class*="modal" i], [class*="popup" i], [class*="cookie" i], [class*="consent" i], [class*="banner" i], [class*="privacy" i]',
        ),
      ).filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });

      for (const root of modalRoots) {
        const controls = Array.from(
          root.querySelectorAll('button, input[type=submit], input[type=button], [role=button]'),
        );
        for (const label of labels) {
          const hit = controls.find(n => {
            const el = n as HTMLElement & { value?: string };
            const t = norm(el.innerText || el.value || n.getAttribute('aria-label') || '');
            return !off(n) && t === label;
          });
          if (hit) {
            (hit as HTMLElement).click();
            return true;
          }
        }
      }

      // Also handle cookie/privacy dismiss buttons outside a semantic dialog, using exact label match on <button> only (never <a> nav links).
      const safeGlobalLabels = ['הבנתי, תודה', 'הבנתי', 'קיבלתי', 'סגירה', 'סגור'];
      const buttons = Array.from(document.querySelectorAll('button, [role=button]'));
      for (const label of safeGlobalLabels) {
        const hit = buttons.find(n => {
          const el = n as HTMLElement;
          const t = norm(el.innerText || n.getAttribute('aria-label') || '');
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && !off(n) && t === label;
        });
        if (hit) {
          (hit as HTMLElement).click();
          return true;
        }
      }

      return false;
    }, DISMISS_MODAL_LABELS);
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
          const selector = 'div, section, li, article, tr, a, [role="listitem"], [role="button"]';

          const collectBlocks = (root: Document | ShadowRoot): Element[] => {
            const found: Element[] = Array.from(root.querySelectorAll(selector));
            const all = root.querySelectorAll('*');
            for (const el of Array.from(all)) {
              if (el.shadowRoot) {
                found.push(...collectBlocks(el.shadowRoot));
              }
            }
            return found;
          };

          const parseAmount = (text: string, minBare: number): number | null => {
            const withoutDates = text.replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ');
            const shekelAmounts: number[] = [];
            const shekelRe = /(?:₪\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*₪)/g;
            let m: RegExpExecArray | null = shekelRe.exec(withoutDates);
            while (m !== null) {
              const raw = (m[1] || m[2] || '').replace(/,/g, '');
              const val = parseFloat(raw);
              if (Number.isFinite(val) && val >= 1) {
                shekelAmounts.push(val);
              }
              m = shekelRe.exec(withoutDates);
            }
            if (shekelAmounts.length > 0) {
              return Math.max(...shekelAmounts);
            }
            let largest = 0;
            const bareMatches =
              withoutDates.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b|\b\d{4,6}(?:\.\d{1,2})\b/g) || [];
            for (const bm of bareMatches) {
              const val = parseFloat(bm.replace(/,/g, ''));
              if (Number.isFinite(val) && val >= minBare && val > largest) {
                largest = val;
              }
            }
            return largest >= minBare ? largest : null;
          };

          const blocks = collectBlocks(document);
          for (const block of blocks) {
            const text = ((block as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 350) continue;
            if (mustMatchKeyword) {
              if (!keywords.some(k => text.includes(k))) continue;
            } else if (!text.includes('₪')) {
              continue;
            }

            const amount = parseAmount(text, mustMatchKeyword ? 10 : 1000);
            if (amount === null) continue;

            const label = text
              .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ')
              .replace(/(?:₪\s*[\d,]+(?:\.\d{1,2})?|[\d,]+(?:\.\d{1,2})?\s*₪)/g, ' ')
              .replace(/[\d][\d.,]*\s*₪?|₪/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 60);
            results.push({ label: label || 'חיסכון', balance: amount });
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

  private async configureStealthPage(targetPage: Page): Promise<void> {
    await targetPage.setUserAgent(USER_AGENT);
    await targetPage.setExtraHTTPHeaders({ 'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8' });
    await targetPage.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  }

  private async prepareStealthPage(): Promise<void> {
    await this.configureStealthPage(this.page);
  }

  private async loadExecSqlTables(
    targetPage: Page,
    url: string,
    expectedDs: string[],
    timeoutMs: number,
  ): Promise<{ redirectedToLogin: boolean; tables: HarelXmlTables }> {
    const tables: HarelXmlTables = {};
    let totalReceived = 0;
    let lastArrival = Date.now();
    const pendingParses: Array<Promise<void>> = [];

    const onResponse = (res: HTTPResponse): void => {
      const resUrl = res.url();
      if (!resUrl.includes('HTTP_Proxy_Script.aspx') || !resUrl.includes('Action=ExecSQL')) {
        return;
      }
      const post = res.request().postData() || '';
      const dMatch = post.match(/\bD="(\d+)"/);
      if (!dMatch) return;
      const dKey = dMatch[1];

      const p = res
        .text()
        .then(txt => {
          tables[dKey] = parseHarelXmlRows(txt);
          totalReceived += 1;
          lastArrival = Date.now();
        })
        .catch(() => {
          // Ignore aborted/empty responses.
        });
      pendingParses.push(p);
    };

    targetPage.on('response', onResponse);
    try {
      await targetPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 35_000 }).catch(() => {});
      if (/login/i.test(targetPage.url())) {
        return { redirectedToLogin: true, tables: {} };
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (/login/i.test(targetPage.url())) {
          return { redirectedToLogin: true, tables: {} };
        }
        const allExpectedPresent = expectedDs.every(k => Object.prototype.hasOwnProperty.call(tables, k));
        const quietMs = Date.now() - lastArrival;
        if (allExpectedPresent && quietMs >= 1000) {
          break;
        }
        if (totalReceived > 0 && quietMs >= 3500) {
          break;
        }
        await delay(200);
      }
      await Promise.allSettled(pendingParses);
      return { redirectedToLogin: false, tables };
    } finally {
      targetPage.off('response', onResponse);
    }
  }

  private async readDetailedAccounts(): Promise<{ redirectedToLogin: boolean; accounts: TransactionsAccount[] }> {
    // 1. Load Pension Lobby (D=1) and Study Funds / Gemel Lobby (D=2) to discover all policies.
    const pensionLobby = await this.loadExecSqlTables(this.page, PENSION_LOBBY_URL, ['1'], 18_000);
    if (pensionLobby.redirectedToLogin) {
      return { redirectedToLogin: true, accounts: [] };
    }
    const pensionRows = pensionLobby.tables['1'] || [];

    const studyLobby = await this.loadExecSqlTables(this.page, STUDY_FUNDS_LOBBY_URL, ['2'], 18_000);
    if (studyLobby.redirectedToLogin) {
      return { redirectedToLogin: true, accounts: [] };
    }
    const studyRows = studyLobby.tables['2'] || [];

    if (pensionRows.length === 0 && studyRows.length === 0) {
      return { redirectedToLogin: false, accounts: [] };
    }

    debug(`Discovered ${pensionRows.length} Harel pension fund(s) and ${studyRows.length} study/gemel fund(s)`);

    // Detect duplicate study-fund names so we append employer names only when needed for clarity.
    const studyNameCounts = new Map<string, number>();
    for (const row of studyRows) {
      const name = nonEmpty(row.SHEM_KUPAT_HISACHON) || nonEmpty(row.SHEM_KEREN) || '';
      studyNameCounts.set(name, (studyNameCounts.get(name) || 0) + 1);
    }

    type DetailJob =
      | { kind: 'pension'; row: HarelXmlRow; url: string; expectedDs: string[] }
      | { kind: 'study'; row: HarelXmlRow; url: string; expectedDs: string[]; disambiguate: boolean };

    const jobs: DetailJob[] = [];
    for (const row of pensionRows) {
      const sugKeren = nonEmpty(row.SUG_KEREN);
      jobs.push({
        kind: 'pension',
        row,
        url: sugKeren ? `${PENSION_DETAIL_BASE_URL}${encodeURIComponent(sugKeren)}` : '',
        expectedDs: ['2', '5', '9', '15'],
      });
    }
    for (const row of studyRows) {
      const heshbon = nonEmpty(row.Mispar_heshbon);
      const name = nonEmpty(row.SHEM_KUPAT_HISACHON) || nonEmpty(row.SHEM_KEREN) || '';
      jobs.push({
        kind: 'study',
        row,
        url: heshbon ? `${STUDY_FUND_DETAIL_BASE_URL}${encodeURIComponent(heshbon)}` : '',
        expectedDs: ['2', '3', '4', '5', '10', '13'],
        disambiguate: (studyNameCounts.get(name) || 0) > 1,
      });
    }

    // 2. Fetch per-policy details using up to 2 tabs in parallel for speed.
    const results: Array<TransactionsAccount | null> = new Array(jobs.length).fill(null);
    let auxPage: Page | null = null;
    try {
      const workers: Page[] = [this.page];
      if (jobs.length >= 2) {
        auxPage = await this.page.browser().newPage();
        await auxPage.setViewport(this.getViewPort());
        await this.configureStealthPage(auxPage);
        workers.push(auxPage);
      }

      let cursor = 0;
      const runWorker = async (workerPage: Page): Promise<void> => {
        while (cursor < jobs.length) {
          const idx = cursor;
          cursor += 1;
          const job = jobs[idx];
          let detailTables: HarelXmlTables = {};
          if (job.url) {
            try {
              const res = await this.loadExecSqlTables(workerPage, job.url, job.expectedDs, 12_000);
              if (!res.redirectedToLogin) {
                detailTables = res.tables;
              }
            } catch (err) {
              debug(`Failed to load Harel detail page #${idx}: ${(err as Error).message}`);
            }
          }

          if (job.kind === 'pension') {
            results[idx] = buildHarelPensionAccount(job.row, detailTables);
          } else {
            results[idx] = buildHarelStudyFundAccount(job.row, detailTables, job.disambiguate);
          }
        }
      };

      await Promise.all(workers.map(w => runWorker(w)));
    } finally {
      if (auxPage) {
        await auxPage.close().catch(() => {});
      }
    }

    const accounts = results.filter((a): a is TransactionsAccount => a !== null);
    return { redirectedToLogin: false, accounts };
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

      const frames = this.page.frames();
      const mainFrame = this.page.mainFrame();
      const childFrames = frames.filter(f => f !== mainFrame);

      // Dismiss privacy/cookie modals safely in main frame and child frames without clicking nav links.
      await dismissModalsInFrame(mainFrame);
      for (const child of childFrames) {
        await dismissModalsInFrame(child);
      }

      // Check ALL child frames first (Harel renders client-view products inside a cross-origin iframe).
      // Prioritizing digital.harel / client-view frames avoids missing tiles when mainFrame URL also contains "client-view".
      const orderedChildFrames = [
        ...childFrames.filter(f => /client-view|digital\.harel|harel-group/i.test(f.url())),
        ...childFrames.filter(f => !/client-view|digital\.harel|harel-group/i.test(f.url())),
      ];

      for (const frame of orderedChildFrames) {
        const hits = await extractTilesFromFrame(frame);
        if (hits.length > 0) {
          return dedupHarelTiles(hits);
        }
      }

      // Fallback: inspect main document in case Harel renders tiles outside the iframe.
      const mainHits = await extractTilesFromFrame(mainFrame);
      if (mainHits.length > 0) {
        return dedupHarelTiles(mainHits);
      }

      await delay(1500);
    }

    return [];
  }

  private async logEmptyProductsDiagnostics(apiTrace: string[]): Promise<void> {
    try {
      const pagePath = sanitizeUrlForLog(this.page.url());
      const frameSummaries: string[] = [];
      for (const f of this.page.frames()) {
        const isMain = f === this.page.mainFrame();
        const url = sanitizeUrlForLog(f.url());
        const stats = await f
          .evaluate(() => {
            const text = (document.body?.innerText || '').trim();
            return {
              textLen: text.length,
              hasShekel: text.includes('₪'),
              iframes: document.querySelectorAll('iframe').length,
            };
          })
          .catch(() => ({ textLen: -1, hasShekel: false, iframes: -1 }));
        frameSummaries.push(
          `${isMain ? 'main' : 'child'}:${url}(len=${stats.textLen},shekel=${stats.hasShekel},iframes=${stats.iframes})`,
        );
      }
      const recentApis = apiTrace.slice(-15).join(', ');
      process.stderr.write(
        `[harel] no balances extracted; page=${pagePath}; frames=[${frameSummaries.join(' | ')}]; apis=[${recentApis}]\n`,
      );
    } catch {
      // Best-effort diagnostics only.
    }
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

    const detailed = await this.readDetailedAccounts();
    if (detailed.redirectedToLogin) {
      debug('Saved Harel session redirected to Login.aspx');
      return null;
    }

    let accounts = detailed.accounts;
    if (accounts.length === 0) {
      try {
        await this.page.goto(PRODUCTS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      } catch (e) {
        debug(`Saved session client-view navigation failed: ${(e as Error).message}`);
        return null;
      }

      if (/login/i.test(this.page.url())) {
        debug('Saved Harel session redirected to Login.aspx');
        return null;
      }

      accounts = await this.readClientViewAccounts(35_000);
    }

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

    // Observe SCValidateOTP response and API traffic (URL path + HTTP status only; zero PII).
    const otpState: {
      result: { status?: number; userInputError?: string; processError?: string } | null;
    } = { result: null };
    const apiTrace: string[] = [];
    const onResponse = (res: HTTPResponse): void => {
      const url = res.url();
      const status = res.status();
      if (/digital\.harel|webapi|client-view/i.test(url)) {
        apiTrace.push(`${status}:${sanitizeUrlForLog(url)}`);
        if (apiTrace.length > 40) {
          apiTrace.shift();
        }
      }
      if (/PostAuthenticate\/SCValidateOTP/i.test(url)) {
        void res
          .json()
          .then(raw => {
            const json = raw as {
              Status?: number;
              Details?: { UserInputError?: string; ProcessError?: string };
            };
            otpState.result = {
              status: json?.Status,
              userInputError: json?.Details?.UserInputError,
              processError: json?.Details?.ProcessError,
            };
          })
          .catch(() => {
            // Non-JSON or already consumed.
          });
      }
    };
    this.page.on('response', onResponse);

    try {
      await this.enterOtpCode((otpCode || '').trim());

      debug('Waiting for Harel SCValidateOTP and post-login redirect');
      const authDeadline = Date.now() + 20_000;
      while (Date.now() < authDeadline) {
        if (otpState.result && otpState.result.status !== undefined && otpState.result.status !== 0) {
          break;
        }
        if (!/login/i.test(this.page.url())) {
          break;
        }
        await delay(500);
      }

      if (otpState.result?.userInputError === 'OTPInvalid') {
        this.emitProgress(ScraperProgressTypes.LoginFailed);
        return {
          success: false,
          errorType: ScraperErrorTypes.InvalidPassword,
          errorMessage: 'Harel rejected the SMS verification code',
        };
      }
      if (otpState.result?.processError === 'UserIsBlocked') {
        this.emitProgress(ScraperProgressTypes.LoginFailed);
        return {
          success: false,
          errorType: ScraperErrorTypes.AccountBlocked,
          errorMessage: 'Harel temporarily blocked login after repeated attempts',
        };
      }

      // Check for explicit invalid OTP message in DOM as fallback.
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

      // Let FedAuth / post-login redirect finish settling before reading policy lobbies.
      await delay(2500);

      const detailed = await this.readDetailedAccounts();
      if (detailed.redirectedToLogin) {
        this.emitProgress(ScraperProgressTypes.LoginFailed);
        return {
          success: false,
          errorType: ScraperErrorTypes.InvalidPassword,
          errorMessage: 'Harel did not complete sign-in after SMS verification',
        };
      }

      let accounts = detailed.accounts;
      if (accounts.length === 0) {
        if (!/client-view\.aspx/i.test(this.page.url())) {
          debug('Navigating to Harel client-view products page as fallback');
          await this.page.goto(PRODUCTS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
          await delay(3000);
        }

        if (/login/i.test(this.page.url())) {
          this.emitProgress(ScraperProgressTypes.LoginFailed);
          return {
            success: false,
            errorType: ScraperErrorTypes.InvalidPassword,
            errorMessage: 'Harel did not complete sign-in after SMS verification',
          };
        }

        accounts = await this.readClientViewAccounts(50_000);
      }

      if (accounts.length === 0) {
        await this.logEmptyProductsDiagnostics(apiTrace);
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
    } finally {
      this.page.off('response', onResponse);
    }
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
