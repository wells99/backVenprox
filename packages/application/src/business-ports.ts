import type { CreditRepository } from './credit-ports.js';
import type { AuthorizedContext } from '../../domain/src/authorization.js';
import type { StockPolicy, Unit } from '../../domain/src/catalog-stock.js';
import type { PersistenceRepositories } from './persistence.js';
import type { Clock, IdGenerator, UnitOfWork } from './ports.js';
import type { CashRepository } from './cash-ports.js';
import type { SalesRepository } from './sales-ports.js';
import type { ReversalRepository } from './reversal-ports.js';
import type { PublicationRepository } from './publication-ports.js';

export interface Category {id:string;store_id:string;name:string;search_key:string;active:boolean;version:number}
export interface Product {id:string;store_id:string;name:string;search_key:string;internal_code:string;code_key:string;unit:Unit;price_cents:number;cost_cents:number|null;category_id:string|null;active:boolean;version:number;barcodes:string[]}
export interface Customer {id:string;store_id:string;name:string;search_key:string;phone:string|null;email:string|null;active:boolean;version:number;confirmation_state:'confirmed'|'local_pending'}
export type ReminderFrequency='once'|'daily'|'weekly'|'monthly'|'yearly';
export interface BillReminder {id:string;store_id:string;description:string;amount_cents:number;anchor_at:string;time_zone:string;frequency:ReminderFrequency;interval:number;active:boolean;generation:number;version:number}
export interface ReminderOccurrence {id:string;store_id:string;rule_id:string;description:string;amount_cents:number;scheduled_at:string;due_at:string;time_zone:string;generation:number;sequence:number;status:'pending'|'resolved';resolved_at:string|null;version:number}
export interface StoreSettings {id:string;store_id:string;version:number;stock_policy:StockPolicy;strict_scope:'local_terminal';images_enabled:false}
export interface TerminalSettings {store_id:string;device_id:string;version:number;automatic_printing:false;session_hours?:number}
export type EntityKind='categories'|'products'|'customers';
export type Entity=Category|Product|Customer;
export type CatalogSort = 'name_asc'|'name_desc'|'price_asc'|'price_desc';
export interface PageQuery {q?:string;code_q?:string;after?:string;limit:number;active?:boolean;sort?:CatalogSort;category_id?:string|null}
export interface Proposal {intention_id:string;store_id:string;entity_type:EntityKind|'settings';entity_id:string;base_version:number;status:'pending'|'conflict';base_json:string;proposal_json:string;actor_id:string}
export interface SettingsRequest {
  intention_id:string;base_version:number;requested_policy:StockPolicy|null;
  state:'awaiting_send'|'awaiting_confirmation'|'confirmed'|'rejected'|'conflict'|'unknown';
  delivery_state:string;device_seq:string|null;code:string|null;resolution_id:string|null;
}
export interface SettingsRequests {items:SettingsRequest[];has_more:boolean}
export interface Intention {intention_id:string;store_id:string;actor_id:string;command_hash:string;result_json:string}
export interface StockBalance {store_id:string;product_id:string;quantity_milli:number;version:number}
export interface StockMovement {id:string;store_id:string;product_id:string;device_id:string;operator_id:string;kind:'entry'|'opening'|'adjustment'|'sale'|'reversal';origin_id:string;item_id:string;delta_milli:number;before_milli:number;after_milli:number;unit:Unit;unit_cost_cents:number|null;reason:string;occurred_at:string;authorization_context:string}
export interface MovementQuery {product_id?:string;from?:string;to?:string;after_at?:string;after_id?:string;limit:number}
export interface BusinessRepository extends CashRepository, SalesRepository, ReversalRepository, CreditRepository {
  lockScope():Promise<void>;
  category(id:string):Promise<Category|undefined>;saveCategory(value:Category):Promise<void>;
  product(id:string):Promise<Product|undefined>;saveProduct(value:Product):Promise<void>;codeOwner(key:string):Promise<string|undefined>;barcodeOwner(barcode:string):Promise<string|undefined>;
  customer(id:string):Promise<Customer|undefined>;saveCustomer(value:Customer):Promise<void>;
  reminder(id:string):Promise<BillReminder|undefined>;reminders():Promise<BillReminder[]>;saveReminder(value:BillReminder):Promise<void>;
  reminderOccurrence(id:string):Promise<ReminderOccurrence|undefined>;reminderOccurrences(ruleId?:string):Promise<ReminderOccurrence[]>;saveReminderOccurrence(value:ReminderOccurrence):Promise<void>;
  page(kind:EntityKind,query:PageQuery):Promise<Entity[]>;
  settings():Promise<StoreSettings>;saveSettings(value:StoreSettings):Promise<void>;
  settingsRequests?():Promise<SettingsRequests>;
  terminalSettings(deviceId:string):Promise<TerminalSettings>;saveTerminalSettings(value:TerminalSettings):Promise<void>;
  intention(id:string):Promise<Intention|undefined>;saveIntention(value:Intention):Promise<void>;
  proposal(id:string):Promise<Proposal|undefined>;saveProposal(value:Proposal):Promise<void>;proposals(kind?:EntityKind|'settings'):Promise<Proposal[]>;
  balance(productId:string):Promise<StockBalance>;saveBalance(value:StockBalance):Promise<void>;
  movements(query:MovementQuery):Promise<StockMovement[]>;movementByOrigin(originId:string,kind:StockMovement['kind'],itemId:string):Promise<StockMovement|undefined>;
  appendMovement(value:StockMovement):Promise<void>;ledgerSum(productId:string):Promise<string>;
  stockProjectionSum?(productId:string):Promise<string>;
}
export interface BusinessTransaction extends PersistenceRepositories { business:BusinessRepository;publication?:Pick<PublicationRepository,'publish'> }
export interface BusinessDependencies {unitOfWork:UnitOfWork<BusinessTransaction>;storeId:string;deviceId:string;local:boolean;clock:Clock;ids:IdGenerator;hash:(value:unknown)=>string;remoteWritesEnabled:boolean}
export type ProductInput={name:string;internal_code:string;unit:Unit;price_cents:number;cost_cents?:number|null;category_id?:string|null;barcodes?:string[];active?:boolean};
export type ProductPatch=Partial<ProductInput>;
export type CustomerInput={name:string;phone?:string|null;email?:string|null;active?:boolean};
export type CustomerPatch=Partial<CustomerInput>;
export type SettingsPatch={stock_policy?:StockPolicy;strict_scope?:'local_terminal';images_enabled?:false};
export type BusinessContext=AuthorizedContext;
