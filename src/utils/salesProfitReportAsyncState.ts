/**
 * Request-generation and period-key guard for Sales Profitability async loaders
 * (summary, product batches, batch orders, and product drilldown modal).
 * Pure TypeScript so it can be exercised directly with deferred promises in Node tests.
 */
export class SalesProfitAsyncGuard {
  public activePeriodKey: string;
  public cacheGen = 0;
  public summaryReqId = 0;
  public modalReqId = 0;
  public selectedProductId: string | null = null;
  private opCounter = 0;
  private latestKeyOps = new Map<string, number>();

  constructor(initialStartDate: string, initialEndDate: string) {
    this.activePeriodKey = `${initialStartDate}::${initialEndDate}`;
  }

  beginSummary(startDate: string, endDate: string): { reqId: number; periodKey: string } {
    const periodKey = `${startDate}::${endDate}`;
    this.activePeriodKey = periodKey;
    const reqId = ++this.summaryReqId;
    return { reqId, periodKey };
  }

  isSummaryCurrent(reqId: number, periodKey: string): boolean {
    return this.summaryReqId === reqId && this.activePeriodKey === periodKey;
  }

  invalidateCaches(nextStartDate?: string, nextEndDate?: string): void {
    if (nextStartDate !== undefined && nextEndDate !== undefined) {
      this.activePeriodKey = `${nextStartDate}::${nextEndDate}`;
    }
    this.cacheGen += 1;
    this.modalReqId += 1;
    this.selectedProductId = null;
  }

  beginModal(productId: string): {
    reqId: number;
    productId: string;
    periodKey: string;
    cacheGen: number;
  } {
    this.selectedProductId = productId;
    const reqId = ++this.modalReqId;
    return {
      reqId,
      productId,
      periodKey: this.activePeriodKey,
      cacheGen: this.cacheGen,
    };
  }

  isModalCurrent(token: {
    reqId: number;
    productId: string;
    periodKey: string;
    cacheGen: number;
  }): boolean {
    return (
      this.modalReqId === token.reqId &&
      this.selectedProductId === token.productId &&
      this.activePeriodKey === token.periodKey &&
      this.cacheGen === token.cacheGen
    );
  }

  closeModal(): void {
    this.modalReqId += 1;
    this.selectedProductId = null;
  }

  beginKeyOp(scope: 'batch' | 'order', key: string): {
    opId: number;
    scopedKey: string;
    periodKey: string;
    cacheGen: number;
  } {
    const scopedKey = `${scope}:${key}`;
    const opId = ++this.opCounter;
    this.latestKeyOps.set(scopedKey, opId);
    return {
      opId,
      scopedKey,
      periodKey: this.activePeriodKey,
      cacheGen: this.cacheGen,
    };
  }

  isKeyCacheCurrent(token: { periodKey: string; cacheGen: number }): boolean {
    return this.activePeriodKey === token.periodKey && this.cacheGen === token.cacheGen;
  }

  isKeyLoadingOwner(token: { opId: number; scopedKey: string }): boolean {
    return this.latestKeyOps.get(token.scopedKey) === token.opId;
  }
}
