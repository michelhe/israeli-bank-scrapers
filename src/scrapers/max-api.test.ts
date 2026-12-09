import { CompanyTypes } from '../definitions';
import { TransactionStatuses, TransactionTypes } from '../transactions';
import { ScraperErrorTypes } from './errors';
import createScraper from './factory';
import MaxScraper from './max';
import MaxApiScraper, { mapMaxApiTransaction, parseFrameLimits } from './max-api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function parseJsonBody(init?: RequestInit): Record<string, any> {
  return typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, any>) : {};
}

describe('MaxApiScraper', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('factory selects MaxScraper by default and MaxApiScraper with max:useMobileApi opt-in', () => {
    const browserScraper = createScraper({
      companyId: CompanyTypes.max,
      startDate: new Date('2026-09-01'),
    });
    expect(browserScraper).toBeInstanceOf(MaxScraper);

    const apiScraper = createScraper({
      companyId: CompanyTypes.max,
      startDate: new Date('2026-09-01'),
      optInFeatures: ['max:useMobileApi'],
    });
    expect(apiScraper).toBeInstanceOf(MaxApiScraper);
  });

  test('authenticates directly via C391 -> C305 and scrapes balances, completed, pending, and installment transactions', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      const url = requestUrl(input);
      const body = parseJsonBody(init);

      if (url.endsWith('/C391/post')) {
        return Promise.resolve(jsonResponse({ DO: {}, CR: { RS: 0, MId: 391 } }));
      }
      if (url.endsWith('/C305/post')) {
        return Promise.resolve(
          jsonResponse({
            DO: {
              Gen: {
                UAuth: true,
                Status: 0,
                RC: 0,
                NewSId: 'sid-rotated-1',
              },
              DLCards: [
                {
                  Index: 0,
                  Number: '1234',
                  Name: 'max executive',
                  Balance: 'יתרת מסגרת:\n₪6,000.00 מתוך ₪10,000.00',
                },
              ],
            },
            CR: { RS: 0, MId: 305 },
          }),
        );
      }
      if (url.endsWith('/C382/post')) {
        expect(body.SId).toBe('sid-rotated-1');
        if (body.vars?.month === '102026') {
          return Promise.resolve(
            jsonResponse({
              DO: {
                Gen: { Status: 0, RC: 0 },
                Trans: {
                  ListCycleDate: [
                    { Type: 1, TotalTitle: 'חיוב ב-10.10.26' },
                    {
                      Type: 0,
                      CNum: '1234',
                      TId: 'arn-111',
                      OriginalARN: 'arn-111',
                      MerchantDescription: 'חנות לדוגמה',
                      CName: 'מזון',
                      PaymentCurrency: 376,
                      PaymentDate: '2026-10-10 00:00:00',
                      PurchaseDateTime: '2026-09-28T10:00:00',
                      ActualPayment: '₪150.00',
                      OriginalAmountDouble: 450.0,
                      PlanDesc: 'תשלומים',
                      Comments: 'תשלום 1 מתוך 3',
                    },
                  ],
                  ListApprovals: [
                    {
                      Type: 0,
                      CNum: '1234',
                      TId: 'arn-222',
                      OriginalARN: 'arn-222',
                      MerchantDescription: 'קפה לדוגמה',
                      CName: 'מסעדות',
                      PaymentCurrency: 376,
                      PurchaseDateTime: '2026-10-20T09:00:00',
                      ActualPayment: '₪22.50',
                      OriginalAmountDouble: 22.5,
                      PlanDesc: 'רגילה',
                      Comments: '',
                    },
                  ],
                },
              },
              CR: { RS: 0, MId: 382 },
            }),
          );
        }
        return Promise.resolve(jsonResponse({ DO: { Trans: {} }, CR: { RS: 0, MId: 382 } }));
      }
      return Promise.resolve(jsonResponse({ DO: {}, CR: { RS: 0 } }));
    });

    const scraper = new MaxApiScraper({
      companyId: CompanyTypes.max,
      startDate: new Date('2026-09-01T00:00:00Z'),
    });
    const res = await scraper.scrape({ username: 'user@example.com', password: 'secret' });

    expect(res.success).toBe(true);
    expect(res.persistentOtpToken).toBeDefined();
    const token = JSON.parse(res.persistentOtpToken!) as { dId: string; keyFp: string; fpr: string };
    expect(token.dId).toMatch(/^LC_/);
    expect(token.fpr).toHaveLength(64);

    expect(res.accounts).toHaveLength(1);
    const acc = res.accounts![0];
    expect(acc.accountNumber).toBe('1234');
    expect(acc.cardFrame).toBe(10000);
    expect(acc.balance).toBe(-4000);
    expect(acc.txns).toHaveLength(2);

    const t0 = acc.txns[0];
    expect(t0.identifier).toBe('arn-111_1');
    expect(t0.chargedAmount).toBe(-150);
    expect(t0.originalAmount).toBe(-450);
    expect(t0.chargedCurrency).toBe('ILS');
    expect(t0.originalCurrency).toBe('ILS');
    expect(t0.type).toBe(TransactionTypes.Installments);
    expect(t0.installments).toEqual({ number: 1, total: 3 });
    expect(t0.category).toBe('מזון');
    expect(t0.status).toBe(TransactionStatuses.Completed);

    const t1 = acc.txns[1];
    expect(t1.identifier).toBe('arn-222');
    expect(t1.status).toBe(TransactionStatuses.Pending);
    expect(t1.chargedAmount).toBe(-22.5);
    expect(fetchSpy).toHaveBeenCalled();
  });

  test('supports one-time SMS device enrollment (C660 -> C661 -> C666) and reuses saved device token', async () => {
    const capturedDIds: string[] = [];
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      const url = requestUrl(input);
      const body = parseJsonBody(init);
      if (url.endsWith('/C305/post')) {
        capturedDIds.push(body.DId);
        return Promise.resolve(
          jsonResponse({
            DO: { Gen: { UAuth: true, Status: -1, RC: 34, FailProcess: 5 } },
            CR: { RS: 0, MId: 305 },
          }),
        );
      }
      if (url.endsWith('/C660/post')) {
        return Promise.resolve(jsonResponse({ DO: {}, CR: { RS: 0, MId: 660 } }));
      }
      if (url.endsWith('/C661/post')) {
        return Promise.resolve(jsonResponse({ DO: { ScreenId: 3, Gen: { RC: 0 } }, CR: { RS: 0, MId: 661 } }));
      }
      if (url.endsWith('/C666/post')) {
        expect(body.vars?.otp).toBe('654321');
        return Promise.resolve(
          jsonResponse({
            DO: {
              DO305: {
                Gen: { UAuth: true, Status: 0, RC: 0, NewSId: 'sid-enrolled' },
                DLCards: [
                  {
                    Index: 0,
                    Number: '9999',
                    Name: 'max card',
                    Balance: 'יתרת מסגרת:\n₪7,000.00 מתוך ₪10,000.00',
                  },
                ],
              },
            },
            CR: { RS: 0, MId: 666 },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ DO: { Trans: {} }, CR: { RS: 0 } }));
    });

    // Without otpCodeRetriever -> TwoFactorRetrieverMissing
    const nonInteractive = new MaxApiScraper({
      companyId: CompanyTypes.max,
      startDate: new Date('2026-10-01'),
    });
    const missingRes = await nonInteractive.scrape({ username: 'u', password: 'p' });
    expect(missingRes.success).toBe(false);
    expect(missingRes.errorType).toBe(ScraperErrorTypes.TwoFactorRetrieverMissing);

    // With otpCodeRetriever + saved device token
    const savedToken = JSON.stringify({ dId: 'LC_saved-device', keyFp: 'k1', fpr: 'f1' });
    const interactive = new MaxApiScraper({
      companyId: CompanyTypes.max,
      startDate: new Date('2026-10-01'),
    });
    const okRes = await interactive.scrape({
      username: 'u',
      password: 'p',
      otpLongTermToken: savedToken,
      otpCodeRetriever: () => Promise.resolve('654321'),
    });
    expect(okRes.success).toBe(true);
    expect(capturedDIds[1]).toBe('LC_saved-device');
    expect(okRes.persistentOtpToken).toBeDefined();
    const parsed = JSON.parse(okRes.persistentOtpToken!) as { dId: string; fpr: string };
    expect(parsed.dId).toBe('LC_saved-device');
    expect(parsed.fpr).toHaveLength(64);
    expect(okRes.accounts?.[0].accountNumber).toBe('9999');
    expect(okRes.accounts?.[0].balance).toBe(-3000);
  });

  test('maps invalid password and blocked account errors cleanly', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ DO: {} }))
      .mockResolvedValueOnce(
        jsonResponse({
          DO: { Gen: { UAuth: false, Status: -1, RC: 11, Msg: 'שם משתמש או סיסמה שגויים' } },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ DO: {} }))
      .mockResolvedValueOnce(
        jsonResponse({
          DO: { Gen: { UAuth: false, Status: -1, RC: 99, Msg: 'החשבון נחסם זמנית' } },
        }),
      );

    const s1 = new MaxApiScraper({ companyId: CompanyTypes.max, startDate: new Date() });
    const r1 = await s1.scrape({ username: 'u', password: 'wrong' });
    expect(r1.success).toBe(false);
    expect(r1.errorType).toBe(ScraperErrorTypes.InvalidPassword);

    const s2 = new MaxApiScraper({ companyId: CompanyTypes.max, startDate: new Date() });
    const r2 = await s2.scrape({ username: 'u', password: 'p' });
    expect(r2.success).toBe(false);
    expect(r2.errorType).toBe(ScraperErrorTypes.AccountBlocked);
  });

  test('parses frame limits and foreign currencies accurately', () => {
    expect(parseFrameLimits('יתרת מסגרת:\n₪5,576.00 מתוך ₪10,000.00')).toEqual({
      creditLimit: 10000,
      openToBuy: 5576,
    });

    const base = {
      Type: 0,
      CNum: '1234',
      MerchantDescription: 'SEVEN BANK',
      PurchaseDateTime: '2026-10-01T10:00:00',
      PaymentDate: '2026-11-10 00:00:00',
      PlanDesc: 'רגילה',
      Comments: '',
    };

    const jpyIso = mapMaxApiTransaction(
      { ...base, PaymentCurrency: 376, ActualPayment: '₪195.00', OriginalAmountDouble: 10000, OriginalCurrency: 'JPY' },
      TransactionStatuses.Completed,
    )!;
    expect([jpyIso.chargedAmount, jpyIso.originalAmount, jpyIso.originalCurrency, jpyIso.chargedCurrency]).toEqual([
      -195,
      -10000,
      'JPY',
      'ILS',
    ]);

    const jpySym = mapMaxApiTransaction(
      { ...base, PaymentCurrency: 376, ActualPayment: '₪195.00', OriginalAmount: '¥10,000' },
      TransactionStatuses.Completed,
    )!;
    expect([jpySym.chargedAmount, jpySym.originalAmount, jpySym.originalCurrency]).toEqual([-195, -10000, 'JPY']);

    const chfNum = mapMaxApiTransaction(
      { ...base, PaymentCurrency: 376, ActualPayment: '₪36.40', OriginalAmountDouble: 8.5, OriginalCurrency: 756 },
      TransactionStatuses.Completed,
    )!;
    expect([chfNum.chargedAmount, chfNum.originalAmount, chfNum.originalCurrency]).toEqual([-36.4, -8.5, 'CHF']);

    const usdBilled = mapMaxApiTransaction(
      { ...base, PaymentCurrency: 840, ActualPayment: '$12.00', OriginalAmountDouble: 12 },
      TransactionStatuses.Completed,
    )!;
    expect([
      usdBilled.chargedAmount,
      usdBilled.originalAmount,
      usdBilled.originalCurrency,
      usdBilled.chargedCurrency,
    ]).toEqual([-12, -12, 'USD', 'USD']);
  });
});
