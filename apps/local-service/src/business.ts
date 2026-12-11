import type { CreditService } from '../../../packages/application/src/credit-service.js';
import type { CatalogService } from '../../../packages/application/src/catalog-service.js';
import type { StockService } from '../../../packages/application/src/stock-service.js';
import type { CashService } from '../../../packages/application/src/cash-service.js';
import type { SalesService } from '../../../packages/application/src/sales-service.js';
import type { ReversalService } from '../../../packages/application/src/reversal-service.js';
import type { ClosureService } from '../../../packages/application/src/closure-service.js';
import type { ReminderService } from '../../../packages/application/src/reminder-service.js';
import type { BusinessContext } from '../../../packages/application/src/business-ports.js';
import type { BusinessIpcCommand } from '../../../packages/contracts/src/catalog-stock.js';
export async function executeBusiness(message:BusinessIpcCommand,context:BusinessContext,catalog:CatalogService,stock:StockService,cash?:CashService,sales?:SalesService,reversal?:ReversalService,closure?:ClosureService,reminders?:ReminderService,credit?:CreditService):Promise<unknown>{
  switch(message.type){
    case 'credit.history':return credit!.history(context,message.customer_id,message.query);
    case 'credit.record':return credit!.record(context,message.intention_id,message.input);
    case 'sales.reverse':return reversal!.reverse(context,message.intention_id,message.input);
    case 'cash.previewClose':return closure!.preview(context,message.session_id);
    case 'cash.close':return closure!.close(context,message.intention_id,message.input);
    case 'cash.getClosure':return closure!.get(context,message.session_id);
    case 'sales.createDraft':return sales!.createDraft(context,message.intention_id,message.sale_id,message.input);
    case 'sales.getDraft':return sales!.getDraft(context,message.sale_id);
    case 'sales.updateDraft':return sales!.updateDraft(context,message.intention_id,message.sale_id,message.expected_version,message.input);
    case 'sales.complete':return sales!.complete(context,message.intention_id,message.input);
    case 'sales.getCompletionResult':return sales!.getCompletionResult(context,message.intention_id);
    case 'reminders.list':return reminders!.list(context);
    case 'reminders.save':return reminders!.save(context,message.intention_id,message.input);
    case 'reminders.resolve':return reminders!.resolve(context,message.intention_id,message.occurrence_id,message.expected_version,message.expected_rule_version,message.at);
    case 'reminders.stop':return reminders!.stop(context,message.intention_id,message.rule_id,message.expected_version);
    case 'cash.getCurrent':return cash!.current(context);
    case 'cash.listSessions':return cash!.list(context,message.query);
    case 'cash.getSession':return cash!.get(context,message.id);
    case 'cash.getMovements':return cash!.movements(context,message.id,message.query);
    case 'cash.open':return cash!.open(context,message.intention_id,message.input);
    case 'cash.registerSupply':return cash!.register(context,message.intention_id,'supply',message.input);
    case 'cash.registerWithdrawal':return cash!.register(context,message.intention_id,'withdrawal',message.input);
    case 'catalog.search':return catalog.list(context,message.entity_type,message.query);
    case 'catalog.get':return catalog.get(context,message.entity_type,message.id);
    case 'catalog.getPending':return catalog.pending(context,message.entity_type);
    case 'products.proposeCreate':return catalog.createProduct(context,message.intention_id,message.input);
    case 'products.proposeUpdate':{const {expected_version,...patch}=message.input;return catalog.updateProduct(context,message.id,message.intention_id,expected_version,patch);}
    case 'categories.proposeCreate':return catalog.createCategory(context,message.intention_id,message.input);
    case 'categories.proposeUpdate':{const {expected_version,...patch}=message.input;return catalog.updateCategory(context,message.id,message.intention_id,expected_version,patch);}
    case 'customers.createMinimal':return catalog.createCustomer(context,message.intention_id,message.input,message.id);
    case 'customers.proposeUpdate':{const {expected_version,...patch}=message.input;return catalog.updateCustomer(context,message.id,message.intention_id,expected_version,patch);}
    case 'settings.get':return catalog.settings(context);
    case 'settings.change':{const {expected_version,...patch}=message.input;return catalog.changeSettings(context,message.intention_id,expected_version,patch);}
    case 'settings.changeTerminal':return catalog.changeTerminalSettings(context,message.intention_id,message.expected_version,message.automatic_printing,message.session_hours);
    case 'stock.getBalances':return stock.balances(context,message.query);
    case 'stock.getMovements':return stock.movements(context,message.query);
    case 'stock.registerEntry':return stock.registerEntry(context,message.intention_id,message.input);
    case 'stock.adjustCount':return stock.adjustCount(context,message.intention_id,message.input);
    case 'stock.rebuildProjection':return stock.rebuild(context,message.intention_id,message.product_id);
  }
}
