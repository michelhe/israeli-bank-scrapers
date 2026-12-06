import { CompanyTypes, SCRAPERS } from '../definitions';
import createScraper from './factory';
import HarelScraper, {
  buildHarelPensionAccount,
  buildHarelStudyFundAccount,
  classifyPensionProduct,
  decodeHarelPersistentState,
  dedupHarelTiles,
  encodeHarelPersistentState,
  extractAmountFromHarelTileText,
  normalizeHarelId,
  normalizeHarelPhone,
  parseHarelDate,
  parseHarelNumber,
  parseHarelXmlRows,
} from './harel';

describe('Harel scraper', () => {
  test('should expose login fields in scrapers constant and factory', () => {
    expect(SCRAPERS.harel).toBeDefined();
    expect(SCRAPERS.harel.loginFields).toEqual(['id', 'phoneNumber', 'otpCodeRetriever', 'otpLongTermToken']);
    const instance = createScraper({ companyId: CompanyTypes.harel, startDate: new Date() });
    expect(instance).toBeInstanceOf(HarelScraper);
  });

  test('normalizes Israeli IDs and mobile phone numbers', () => {
    expect(normalizeHarelId('12345678')).toBe('012345678');
    expect(normalizeHarelId(' 123-456-789 ')).toBe('123456789');
    expect(normalizeHarelId('123')).toBeNull();

    expect(normalizeHarelPhone('054-123-4567')).toBe('0541234567');
    expect(normalizeHarelPhone('+972 54 123 4567')).toBe('0541234567');
    expect(normalizeHarelPhone('541234567')).toBe('0541234567');
    expect(normalizeHarelPhone('03-5551234')).toBeNull();
  });

  test('classifies pension, keren hishtalmut, gemel, and managers insurance products', () => {
    expect(classifyPensionProduct('קרן פנסיה מקיפה')).toBe('pension');
    expect(classifyPensionProduct('קרן השתלמות הראל')).toBe('keren_hishtalmut');
    expect(classifyPensionProduct('קופת גמל להשקעה')).toBe('gemel_lehashkaa');
    expect(classifyPensionProduct('קופת גמל לתגמולים')).toBe('kupat_gemel');
    expect(classifyPensionProduct('ביטוח מנהלים')).toBe('managers_insurance');
    expect(classifyPensionProduct('חיסכון כללי')).toBe('savings');
  });

  test('encodes and decodes persistent cookie session state with TTL check', () => {
    const encoded = encodeHarelPersistentState({
      v: 1,
      savedAt: Date.now(),
      cookies: [
        {
          name: 'FedAuth',
          value: 'cookie-val',
          domain: 'www.harel-group.co.il',
          path: '/',
          secure: true,
          httpOnly: true,
        },
      ],
    });

    const decoded = decodeHarelPersistentState(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.cookies).toHaveLength(1);
    expect(decoded?.cookies[0].name).toBe('FedAuth');

    // Expired state (> 7 days) returns null
    const expired = encodeHarelPersistentState({
      v: 1,
      savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
      cookies: [
        {
          name: 'FedAuth',
          value: 'stale',
          domain: 'www.harel-group.co.il',
          path: '/',
        },
      ],
    });
    expect(decodeHarelPersistentState(expired)).toBeNull();
    expect(decodeHarelPersistentState('not-valid-base64-json')).toBeNull();
  });

  test('deduplicates Harel DOM tiles by balance keeping shortest tightest label', () => {
    const accounts = dedupHarelTiles([
      { label: 'קרן פנסיה מקיפה פרטים נוספים וצפייה בפעולות', balance: 254321.5 },
      { label: 'קרן פנסיה מקיפה', balance: 254321.5 },
      { label: 'קרן השתלמות', balance: 118450.25 },
      { label: 'קרן השתלמות מסלול מניות לצפייה בדוח', balance: 118450.25 },
    ]);

    expect(accounts).toEqual([
      {
        accountNumber: 'harel:קרן פנסיה מקיפה',
        label: 'קרן פנסיה מקיפה',
        productType: 'pension',
        balance: 254321.5,
        currency: 'ILS',
        txns: [],
      },
      {
        accountNumber: 'harel:קרן השתלמות',
        label: 'קרן השתלמות',
        productType: 'keren_hishtalmut',
        balance: 118450.25,
        currency: 'ILS',
        txns: [],
      },
    ]);
  });

  test('prefers shekel-tagged balances over policy numbers and ignores dates', () => {
    expect(extractAmountFromHarelTileText('קרן פנסיה פוליסה 12345678 נכון ל-06.12.2026 צבירה ₪ 250,400.50')).toBe(
      250400.5,
    );
    expect(extractAmountFromHarelTileText('קרן השתלמות 95,200 ₪ פוליסה 87654321')).toBe(95200);
    expect(extractAmountFromHarelTileText('קרן פנסיה 123,456.78')).toBe(123456.78);
    expect(extractAmountFromHarelTileText('פוליסה 12345678 מתאריך 06.12.2026')).toBeNull();
  });

  test('parses Harel BI XML rows, numbers, percentages, and dates', () => {
    const xml =
      '<Table><Rows><Row SHEM_KEREN="הראל פנסיה" SHEM_MIFAL="חברה בע&quot;מ" AHUZ_DMEI_NIHUL_ITRA="0.18%" ITRA_SGIRA="500123.45" /></Rows></Table>';
    const rows = parseHarelXmlRows(xml);
    expect(rows).toHaveLength(1);
    expect(rows[0].SHEM_MIFAL).toBe('חברה בע"מ');
    expect(parseHarelNumber(rows[0].AHUZ_DMEI_NIHUL_ITRA)).toBe(0.18);
    expect(parseHarelNumber('1,234.56 ₪')).toBe(1234.56);
    expect(parseHarelDate('2026-10-01 00:00:00')).toBe('2026-10-01');
    expect(parseHarelDate('המידע נכון לתאריך: 01.11.2026')).toBe('2026-11-01');
    expect(parseHarelDate('09/2026')).toBe('2026-09-01');
  });

  test('builds detailed Harel pension account with tracks, fees, coverage, and deposits', () => {
    const account = buildHarelPensionAccount(
      {
        SUG_KEREN: '101',
        SHEM_KEREN: 'הראל פנסיה',
        PIDYON_TOTAL: '1200000.50',
        TSUA_ISHIT: '11.42',
      },
      {
        '2': [
          {
            SUG_KEREN: '101',
            ITRA_SGIRA: '1200000.50',
            ITRA_LETHILAT_SHANA: '1050000',
            SAX_HAFKADOT_SHANA: '60000',
            SAX_REVAHIM_SHANA: '92000',
            SAX_DMEI_NIHUL_SHANA: '1500',
            ALUT_KISUI_BITUHI_SHANA: '500',
            ITRA_SGIRA_SHANA_OVED: '400000',
            ITRA_SGIRA_SHANA_MAAVID: '450000',
            ITRA_SGIRA_SHANA_PITZUIM: '350000.50',
            AHUZ_DMEI_NIHUL_HAFKADOT: '1.0%',
            AHUZ_DMEI_NIHUL_ITRA: '0.15%',
            OMDAN_PENSIA_ZIKNA: '14500',
            PENSIA_NECHUT: '18000',
            GIL_PRISHA: '67',
            TEUR_STATUS_BITUACH_NOCHEHI: 'פעיל רגיל',
            SHEM_MIFAL: 'חברת דוגמה בע"מ',
            TAARICH_HITZTARFUT_LE_TSUA: '2018-03-01 00:00:00',
            TEUR_MASLUL_BITUACH_NOCHEHI: 'מסלול עתיר חיסכון',
          },
        ],
        '8': [{ Nahonut_Date: 'המידע נכון לתאריך: 30.11.2026' }],
        '9': [
          {
            KOD_MASLUL_OTZAR: '13245',
            SHEM_MASLUL: 'מניות סחיר',
            ITRA: '1200000.50',
            AHUZ_ITRA: '100',
            Achuz_Alut_Shnatit_Zfuya: '0.025',
          },
        ],
        '15': [{ KOD_MASLUL_OTZAR: '13245', TSUA: '12.35%' }],
        '5': [
          {
            TAARICH_ERECH: '10/2026',
            TAARICH_TOKEF: '09/2026',
            SHEM_MAAVID_MESHALEM: 'חברת דוגמה בע"מ',
            TOTAL_HAFKADOT_OVED: '1800',
            TOTAL_HAFKADOT_MAAVID: '1950',
            TOTAL_HAFKADOT_PITZUIM: '2500',
            TOTAL_HAFKADOT: '6250',
          },
        ],
      },
    );

    expect(account).not.toBeNull();
    expect(account?.accountNumber).toBe('pension-101');
    expect(account?.productType).toBe('pension');
    expect(account?.balance).toBe(1200000.5);
    expect(account?.pensionDetails?.managementFeeDepositPercent).toBe(1);
    expect(account?.pensionDetails?.managementFeeAccumulationPercent).toBe(0.15);
    expect(account?.pensionDetails?.asOfDate).toBe('2026-11-30');
    expect(account?.pensionDetails?.projectedMonthlyPension).toBe(14500);
    expect(account?.pensionDetails?.investmentTracks).toEqual([
      {
        code: '13245',
        name: 'מניות סחיר',
        balance: 1200000.5,
        allocationPercent: 100,
        ytdYieldPercent: 12.35,
        expectedAnnualCostPercent: 0.025,
      },
    ]);
    expect(account?.txns).toHaveLength(1);
    expect(account?.txns[0].chargedAmount).toBe(6250);
    expect(account?.txns[0].date).toBe('2026-10-01T00:00:00.000Z');
  });

  test('builds detailed Harel Keren Hishtalmut account with liquidity, fees, tracks, and deposits', () => {
    const account = buildHarelStudyFundAccount(
      {
        Mispar_heshbon: '99887766',
        SHEM_KUPAT_HISACHON: 'הראל קרן השתלמות',
        SHEM_MIFAL: 'מעסיק דוגמה',
        ITRA_SGIRA: '150250.75',
      },
      {
        '2': [
          {
            Mispar_heshbon: '99887766',
            SHEM_KUPAT_HISACHON: 'הראל קרן השתלמות',
            SHEM_MIFAL: 'מעסיק דוגמה',
            TEUR_STATUS_BITUACH_mekutzar: 'פעיל',
            AHUZ_DMEI_NIHUL_HAFKADOT: '0',
            AHUZ_DMEI_NIHUL_ITRA: '0.35',
            TSUA_ISHIT: '14.2',
            Taarich_pticha: '2022-05-01 00:00:00',
            ITRA_SGIRA: '150250.75',
          },
        ],
        '3': [
          {
            TAARICH_NEZILUT: '2028-05-01 00:00:00',
            TEUR_MAAMAD_NEZILUT: 'לא נזיל',
          },
        ],
        '5': [
          {
            KOD_MASLUL_OTZAR: '5511',
            SHEM_MASLUL: 'S&P 500 עוקב מדד',
            ITRA: '150250.75',
            AHUZ_ITRA: '100',
            Achuz_Alut_Shnatit_Zfuya: '0.01',
          },
        ],
        '13': [{ KOD_MASLUL_OTZAR: '5511', TSUA: '15.8%' }],
        '10': [
          {
            ITRA_LETHILAT_SHANA: '120000',
            SAX_HAFKADOT_SHANA: '15000',
            SAX_REVAHIM_SHANA: '15600',
            SAX_DMEI_NIHUL_SHANA: '349.25',
            ITRA_SGIRA: '150250.75',
          },
        ],
        '4': [
          {
            TAARICH_ERECH: '2026-11-10 00:00:00',
            TAARICH_TOKEF: '2026-10-01 00:00:00',
            SHEM_MAAVID_MESHALEM: 'מעסיק דוגמה',
            TOTAL_HAFKADOT_OVED: '400',
            TOTAL_HAFKADOT_MAAVID: '1200',
            TOTAL_HAFKADOT: '1600',
          },
        ],
      },
      true,
    );

    expect(account).not.toBeNull();
    expect(account?.accountNumber).toBe('99887766');
    expect(account?.label).toBe('הראל קרן השתלמות (מעסיק דוגמה)');
    expect(account?.productType).toBe('keren_hishtalmut');
    expect(account?.pensionDetails?.liquidityDate).toBe('2028-05-01');
    expect(account?.pensionDetails?.liquidityStatus).toBe('לא נזיל');
    expect(account?.pensionDetails?.managementFeeAccumulationPercent).toBe(0.35);
    expect(account?.pensionDetails?.investmentTracks?.[0].ytdYieldPercent).toBe(15.8);
    expect(account?.txns).toHaveLength(1);
    expect(account?.txns[0].chargedAmount).toBe(1600);
  });
});
