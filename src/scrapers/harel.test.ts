import { CompanyTypes, SCRAPERS } from '../definitions';
import createScraper from './factory';
import HarelScraper, {
  classifyPensionProduct,
  decodeHarelPersistentState,
  dedupHarelTiles,
  encodeHarelPersistentState,
  extractAmountFromHarelTileText,
  normalizeHarelId,
  normalizeHarelPhone,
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
});
