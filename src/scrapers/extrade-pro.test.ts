import { CompanyTypes, SCRAPERS } from '../definitions';
import { TransactionStatuses, TransactionTypes } from '../transactions';
import { ScraperErrorTypes } from './errors';
import ExtradeProScraper from './extrade-pro';
import createScraper from './factory';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('eXtrade Pro scraper', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('should expose login fields in scrapers constant and factory', () => {
    expect(SCRAPERS.extradePro).toBeDefined();
    expect(SCRAPERS.extradePro.loginFields).toEqual(['username', 'password']);
    const instance = createScraper({ companyId: CompanyTypes.extradePro, startDate: new Date() });
    expect(instance).toBeInstanceOf(ExtradeProScraper);
  });

  test('login() authenticates with username and password and maps login errors', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          Login: {
            SessionKey: 'session-uuid-1234',
            '-LastLogin': '2026-12-06T08:00:00Z',
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            Exception: {
              '-ExceptionType': 'PasswordExpiredException',
              Message: 'Password expired',
            },
          },
          401,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            Exception: {
              '-ExceptionType': 'UserBlockedException',
              Message: 'User blocked',
            },
          },
          401,
        ),
      );

    const okScraper = new ExtradeProScraper({ companyId: CompanyTypes.extradePro, startDate: new Date() });
    const okRes = await okScraper.login({ username: 'trader1', password: 'secret' });
    expect(okRes).toEqual({ success: true });
    expect(fetchSpy.mock.calls[0][0]).toBe('https://extradepro.xnes.co.il/api/v2/json2/login');
    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual({
      Login: { User: 'trader1', Password: 'secret' },
    });

    const expScraper = new ExtradeProScraper({ companyId: CompanyTypes.extradePro, startDate: new Date() });
    const expRes = await expScraper.login({ username: 'trader1', password: 'old' });
    expect(expRes.success).toBe(false);
    expect(expRes.errorType).toBe(ScraperErrorTypes.ChangePassword);

    const blockedScraper = new ExtradeProScraper({ companyId: CompanyTypes.extradePro, startDate: new Date() });
    const blockedRes = await blockedScraper.login({ username: 'trader1', password: 'bad' });
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.errorType).toBe(ScraperErrorTypes.AccountBlocked);
  });

  test('scrape() fetches accounts, rotated session, balances, holdings with metadata, and signed transactions', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      // 1. Login
      .mockResolvedValueOnce(
        jsonResponse({
          Login: { SessionKey: 'initial-session' },
        }),
      )
      // 2. Accounts (single object form to verify normalizeArray)
      .mockResolvedValueOnce(
        jsonResponse({
          UserAccounts: {
            UserAccount: {
              '-key': '123456',
              '-name': '123456',
            },
          },
        }),
      )
      // 3. Account init (rotates session key)
      .mockResolvedValueOnce(
        jsonResponse({
          Init: { SessionKey: 'rotated-session' },
        }),
      )
      // 4. Balances + holdings
      .mockResolvedValueOnce(
        jsonResponse({
          View: {
            Account: {
              OnlineValue: 150000.5,
              OnlineCash: 12000.25,
              MorningValue: 149000,
              BalanceCacheDate: '2026-12-06T00:00:00+02:00',
              CurrencyCode: 'ILS',
              OnlineCashByCurrency: [
                { Code: 'ILS', Value: 10000 },
                { Code: 'USD', Value: 540.5 },
              ],
              AccountPosition: {
                Balance: [
                  {
                    EquityNumber: '001183441',
                    OnlineNV: 100,
                    MorningNV: 100,
                    LastRate: 1380.0025,
                    AveragePrice: 1200,
                    OnlineVL: 138000.25,
                    OnlineNisVL: 138000.25,
                    AveragePriceProfitLoss: 18000.25,
                    AveragePriceProfitLossNis: 18000.25,
                    AveragePriceProfitLossPercentage: 15.0,
                    OnlinePercentage: 92.0,
                    CurrencyCode: 'ILS',
                    Group: 'ETF',
                  },
                  {
                    // Closed zero position should be filtered out
                    EquityNumber: '000999999',
                    OnlineNV: 0,
                    MorningNV: 0,
                    OnlineNisVL: 0,
                  },
                ],
              },
            },
          },
        }),
      )
      // 5. Security metadata
      .mockResolvedValueOnce(
        jsonResponse({
          Table: {
            Security: {
              '-Key': '1183441',
              EngName: 'iShares Core S&P 500',
              HebName: 'איישרס S&P 500',
              CurrencyCode: 'ILS',
              Exchange: 'TASE',
              ItemType: 'ETF',
              IsForeign: false,
              LastKnownRate: 1380.0025,
            },
          },
        }),
      )
      // 6. Transactions
      .mockResolvedValueOnce(
        jsonResponse({
          Transactions: {
            Transaction: [
              {
                ActionDate: '20/11/2026',
                ValidityDate: '21/11/2026',
                EquityNumber: '001183441',
                Name: 'איישרס S&P 500',
                Action: 'ק/חו"ל',
                NV: 10,
                Price: 500,
                VL: 5000,
                NisVL: 18500,
                CurrencyCode: 'USD',
                Commission: 5,
                CommissionCurrencyCode: 'USD',
                TaxVL: 0,
              },
              {
                ActionDate: '25/11/2026',
                ValidityDate: '25/11/2026',
                EquityNumber: '00000000',
                Name: 'הפקדת מזומן',
                Action: 'הפקדה',
                NV: 20000,
                Price: 1,
                VL: 20000,
                NisVL: 20000,
                CurrencyCode: 'ILS',
                Commission: 0,
                TaxVL: 0,
              },
              {
                ActionDate: '26/11/2026',
                ValidityDate: '26/11/2026',
                EquityNumber: '001183441',
                Name: 'עמלת ניהול',
                Action: 'מש/עמל',
                NV: 5,
                Price: 1,
                VL: 5,
                NisVL: 18.5,
                CurrencyCode: 'USD',
              },
              {
                // Older than startDate -> filtered out
                ActionDate: '01/01/2026',
                ValidityDate: '01/01/2026',
                Name: 'Old deposit',
                Action: 'הפקדה',
                VL: 100,
                NisVL: 100,
                CurrencyCode: 'ILS',
              },
            ],
          },
        }),
      );

    const scraper = new ExtradeProScraper({
      companyId: CompanyTypes.extradePro,
      startDate: new Date('2026-11-01T00:00:00Z'),
    });

    const result = await scraper.scrape({ username: 'trader1', password: 'secret' });
    expect(result.success).toBe(true);
    expect(result.accounts).toHaveLength(1);

    // Ensure rotated session header was used on balances & transactions calls
    const balancesCall = fetchSpy.mock.calls[3];
    expect(balancesCall[0] as string).toContain('/v2/json2/account/view/balances?account=123456&fields=');
    expect((balancesCall[1]?.headers as Record<string, string>).session).toBe('rotated-session');

    const account = result.accounts![0];
    expect(account.accountNumber).toBe('123456');
    expect(account.balance).toBe(150000.5);
    expect(account.cashBalance).toBe(12000.25);
    expect(account.currency).toBe('ILS');
    expect(account.cashByCurrency).toEqual([
      { currency: 'ILS', amount: 10000 },
      { currency: 'USD', amount: 540.5 },
    ]);
    expect(account.holdings).toEqual([
      {
        securityId: '1183441',
        name: 'iShares Core S&P 500',
        hebrewName: 'איישרס S&P 500',
        quantity: 100,
        price: 1380.0025,
        averagePrice: 1200,
        marketValue: 138000.25,
        marketValueIls: 138000.25,
        profitLoss: 18000.25,
        profitLossIls: 18000.25,
        profitLossPercent: 15.0,
        weightPercent: 92.0,
        currency: 'ILS',
        exchange: 'TASE',
        assetType: 'ETF',
        isForeign: false,
      },
    ]);

    expect(account.txns).toHaveLength(3);
    // Buy foreign -> negative cash flow
    expect(account.txns[0]).toMatchObject({
      type: TransactionTypes.Normal,
      status: TransactionStatuses.Completed,
      date: '2026-11-20T00:00:00.000Z',
      processedDate: '2026-11-21T00:00:00.000Z',
      originalAmount: -5000,
      originalCurrency: 'USD',
      chargedAmount: -18500,
      chargedCurrency: 'ILS',
      category: 'ק/חו"ל',
      description: 'ק/חו"ל - איישרס S&P 500',
    });
    expect(account.txns[0].memo).toContain('eq=1183441');
    expect(account.txns[0].memo).toContain('qty=10 @ 500');
    expect(account.txns[0].memo).toContain('commission=5 USD');

    // Deposit -> positive cash flow
    expect(account.txns[1]).toMatchObject({
      originalAmount: 20000,
      originalCurrency: 'ILS',
      chargedAmount: 20000,
      chargedCurrency: 'ILS',
      category: 'הפקדה',
    });

    // Fee withdrawal -> negative cash flow
    expect(account.txns[2]).toMatchObject({
      originalAmount: -5,
      originalCurrency: 'USD',
      chargedAmount: -18.5,
      chargedCurrency: 'ILS',
      category: 'מש/עמל',
    });
  });
});
