import type {
  CustomerContextResponse,
  EnterpriseAffectedOrdersResponse,
  EnterpriseAlternativesResponse,
  EnterpriseCommandReceipt,
  EnterpriseCommandRequest,
  EnterpriseInventoryResponse,
  EnterpriseInvoiceContextResponse,
  EnterprisePurchaseOrderResponse,
  GetAffectedOrdersArgs,
  GetCustomerContextArgs,
  GetInventoryArgs,
  GetInvoiceContextArgs,
  GetPurchaseOrderArgs,
  ListAlternativesArgs,
} from '@nexus/contracts';

export interface EnterpriseReadOptions {
  readonly sandboxId: string;
  readonly correlationId: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface EnterpriseReadPort {
  getPurchaseOrder(
    input: GetPurchaseOrderArgs,
    options: EnterpriseReadOptions,
  ): Promise<EnterprisePurchaseOrderResponse>;
  getInventory(
    input: GetInventoryArgs,
    options: EnterpriseReadOptions,
  ): Promise<EnterpriseInventoryResponse>;
  getAffectedOrders(
    input: GetAffectedOrdersArgs,
    options: EnterpriseReadOptions,
  ): Promise<EnterpriseAffectedOrdersResponse>;
  listAlternatives(
    input: ListAlternativesArgs,
    options: EnterpriseReadOptions,
  ): Promise<EnterpriseAlternativesResponse>;
  getInvoiceContext(
    input: GetInvoiceContextArgs,
    options: EnterpriseReadOptions,
  ): Promise<EnterpriseInvoiceContextResponse>;
  getCustomerContext(
    input: GetCustomerContextArgs,
    options: EnterpriseReadOptions,
  ): Promise<CustomerContextResponse>;
}

export interface EnterpriseCommandOptions {
  readonly sandboxId: string;
  readonly correlationId: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface EnterpriseCommandPort {
  executeCommand(
    input: EnterpriseCommandRequest,
    options: EnterpriseCommandOptions,
  ): Promise<EnterpriseCommandReceipt>;
  getCommandReceipt(
    idempotencyKey: string,
    options: EnterpriseCommandOptions,
  ): Promise<EnterpriseCommandReceipt>;
}
