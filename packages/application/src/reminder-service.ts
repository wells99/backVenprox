import { BusinessBase, businessConflict, businessError } from './business-base.js';
import type { BusinessContext, BusinessDependencies, BillReminder, ReminderOccurrence, ReminderFrequency } from './business-ports.js';
import { ApplicationError } from './application-error.js';
import { catalogText, validMoney } from '../../domain/src/catalog-stock.js';

export type ReminderSaveInput={mode:'create'|'edit'|'postpone';scope:'occurrence'|'future';rule_id:string;occurrence_id?:string;expected_version?:number;expected_rule_version?:number;description:string;amount_cents:number;due_at:string;frequency:ReminderFrequency;interval:number;at:string};
const zone='America/Sao_Paulo';
function validAt(value:string){if(typeof value!=='string'||!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))return false;const d=new Date(value+':00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,16)===value;}
function occurrenceAt(rule:Pick<BillReminder,'anchor_at'|'frequency'|'interval'>,sequence:number){
  if(!validAt(rule.anchor_at)||!Number.isSafeInteger(sequence)||sequence<0)return undefined;
  const [year=0,month=0,day=0]=rule.anchor_at.slice(0,10).split('-').map(Number);let date:Date;
  if(rule.frequency==='monthly'||rule.frequency==='yearly'){const target=month-1+(rule.frequency==='monthly'?sequence*rule.interval:0),targetYear=year+(rule.frequency==='yearly'?sequence*rule.interval:Math.floor(target/12)),targetMonth=target%12,last=new Date(Date.UTC(targetYear,targetMonth+1,0)).getUTCDate();date=new Date(Date.UTC(targetYear,targetMonth,Math.min(day,last)));}
  else if(rule.frequency==='daily'||rule.frequency==='weekly')date=new Date(Date.UTC(year,month-1,day+sequence*rule.interval*(rule.frequency==='weekly'?7:1)));
  else if(rule.frequency==='once'&&sequence===0)return rule.anchor_at;else return undefined;
  if(!Number.isFinite(date.getTime())||date.getUTCFullYear()>2099)return undefined;return date.toISOString().slice(0,10)+rule.anchor_at.slice(10);
}
const required=(value:unknown,max:number)=>{const text=catalogText(value,max);if(!text)throw businessError('INVALID_REMINDER_TEXT','Informe uma descrição válida.');return text;};
export class ReminderService extends BusinessBase {
  constructor(deps:BusinessDependencies){super(deps);}
  async list(context:BusinessContext){this.authorize(context,'catalog.read');return this.transaction(async(tx)=>({rules:await tx.business.reminders(),occurrences:(await Promise.all((await tx.business.reminders()).map((r)=>tx.business.reminderOccurrences(r.id)))).flat(),scope:this.scope(),as_of:this.now()}));}
  private validate(input:ReminderSaveInput){
    const description=required(input.description,160);if(!validMoney(input.amount_cents)||input.amount_cents>999999999)throw businessError('INVALID_REMINDER_AMOUNT','Informe um valor válido, inclusive zero, de até R$ 9.999.999,99.');
    if(!['once','daily','weekly','monthly','yearly'].includes(input.frequency)||!Number.isInteger(input.interval)||input.interval<1||input.interval>365)throw businessError('INVALID_REMINDER_FREQUENCY','Selecione uma frequência e um intervalo entre 1 e 365.');
    if(!validAt(input.due_at)||!validAt(input.at))throw businessError('INVALID_REMINDER_DATE','Informe uma data e hora válidas entre 2000 e 2099.');
    if(input.mode==='postpone'&&input.scope!=='occurrence')throw businessError('INVALID_REMINDER_ACTION');
    try{new Intl.DateTimeFormat('en',{timeZone:zone}).format();}catch{throw businessError('INVALID_REMINDER_TIME_ZONE');}
    return description;
  }
  async save(context:BusinessContext,intention:string,input:ReminderSaveInput){
    this.authorize(context,'settings.manage');const description=this.validate(input),id=input.rule_id;
    return this.transaction((tx)=>this.replay(tx,context,intention,{kind:'reminder.save',input},async()=>{
      if(input.mode==='create'){
        if(await tx.business.reminder(id))throw businessConflict('REMINDER_ID_IN_USE','Esta conta já foi criada.');
        const rule:BillReminder={id,store_id:this.deps.storeId,description,amount_cents:input.amount_cents,anchor_at:input.due_at,time_zone:zone,frequency:input.frequency,interval:input.frequency==='once'?1:input.interval,active:true,generation:1,version:1};
        const at=occurrenceAt(rule,0);if(!at)throw businessError('INVALID_REMINDER_DATE');
        const occurrence:ReminderOccurrence={id:this.deps.ids.generate(),store_id:this.deps.storeId,rule_id:id,description,amount_cents:input.amount_cents,scheduled_at:at,due_at:at,time_zone:zone,generation:1,sequence:0,status:'pending',resolved_at:null,version:1};
        await tx.business.saveReminder(rule);await tx.business.saveReminderOccurrence(occurrence);await this.event(tx,context,intention,'bill_reminder.created.v1',{rule,occurrence});return {rule,occurrence};
      }
      const rule=await tx.business.reminder(id),occurrence=input.occurrence_id?await tx.business.reminderOccurrence(input.occurrence_id):undefined;
      if(!rule||!occurrence||occurrence.rule_id!==rule.id)throw new ApplicationError('REMINDER_NOT_FOUND','Lembrete não encontrado.','not_found');
      if(occurrence.status!=='pending')throw businessConflict('REMINDER_ALREADY_RESOLVED','Ocorrências resolvidas são preservadas e não podem ser editadas.');
      if(input.expected_version!==occurrence.version||input.expected_rule_version!==rule.version)throw businessConflict('REMINDER_VERSION_CONFLICT','O lembrete mudou. Atualize a agenda e revise os dados.');
      if(input.mode==='postpone'){
        if(input.due_at<=occurrence.due_at||input.due_at<=input.at||description!==occurrence.description||input.amount_cents!==occurrence.amount_cents)throw businessError('INVALID_REMINDER_POSTPONEMENT','Adiamento altera somente esta ocorrência e exige data posterior ao vencimento atual.');
        const next={...occurrence,due_at:input.due_at,version:occurrence.version+1};await tx.business.saveReminderOccurrence(next);await this.event(tx,context,intention,'reminder_occurrence.postponed.v1',{base_version:occurrence.version,occurrence:next});return {rule,occurrence:next};
      }
      let nextRule=rule,nextOccurrence:ReminderOccurrence;
      if(input.scope==='occurrence'){nextRule={...rule,version:rule.version+1};nextOccurrence={...occurrence,description,amount_cents:input.amount_cents,due_at:input.due_at,version:occurrence.version+1};}
      else{
        if(!rule.active)throw businessConflict('REMINDER_SERIES_STOPPED','A série foi interrompida; edite somente esta ocorrência.');
        const changed=input.due_at!==occurrence.due_at||input.frequency!==rule.frequency||input.interval!==rule.interval;
        nextRule={...rule,description,amount_cents:input.amount_cents,frequency:input.frequency,interval:input.frequency==='once'?1:input.interval,anchor_at:changed?input.due_at:rule.anchor_at,generation:rule.generation+(changed?1:0),version:rule.version+1};
        nextOccurrence={...occurrence,description,amount_cents:input.amount_cents,due_at:input.due_at,scheduled_at:changed?input.due_at:occurrence.scheduled_at,generation:nextRule.generation,sequence:changed?0:occurrence.sequence,version:occurrence.version+1};
      }
      await tx.business.saveReminder(nextRule);await tx.business.saveReminderOccurrence(nextOccurrence);await this.event(tx,context,intention,'bill_reminder.updated.v1',{base_rule_version:rule.version,base_occurrence_version:occurrence.version,rule:nextRule,occurrence:nextOccurrence});return {rule:nextRule,occurrence:nextOccurrence};
    }));
  }
  async resolve(context:BusinessContext,intention:string,id:string,expectedVersion:number,expectedRuleVersion:number,at:string){
    this.authorize(context,'settings.manage');if(!validAt(at))throw businessError('INVALID_REMINDER_DATE');
    return this.transaction((tx)=>this.replay(tx,context,intention,{kind:'reminder.resolve',id,expectedVersion,expectedRuleVersion,at},async()=>{
      const occurrence=await tx.business.reminderOccurrence(id);if(!occurrence)throw new ApplicationError('REMINDER_NOT_FOUND','Lembrete não encontrado.','not_found');const rule=await tx.business.reminder(occurrence.rule_id);if(!rule)throw new ApplicationError('REMINDER_NOT_FOUND','Lembrete não encontrado.','not_found');
      if(occurrence.status!=='pending')throw businessConflict('REMINDER_ALREADY_RESOLVED','Esta ocorrência já foi resolvida.');if(occurrence.version!==expectedVersion||rule.version!==expectedRuleVersion)throw businessConflict('REMINDER_VERSION_CONFLICT','O lembrete mudou. Atualize a agenda e revise os dados.');
      const resolved={...occurrence,status:'resolved' as const,resolved_at:at,version:occurrence.version+1};let next:ReminderOccurrence|undefined;
      if(rule.active&&rule.frequency!=='once'&&!(await tx.business.reminderOccurrences(rule.id)).some((item)=>item.status==='pending'&&item.id!==occurrence.id)){const due=occurrenceAt(rule,occurrence.sequence+1);if(due)next={id:this.deps.ids.generate(),store_id:this.deps.storeId,rule_id:rule.id,description:rule.description,amount_cents:rule.amount_cents,scheduled_at:due,due_at:due,time_zone:rule.time_zone,generation:rule.generation,sequence:occurrence.sequence+1,status:'pending',resolved_at:null,version:1};}
      await tx.business.saveReminderOccurrence(resolved);if(next)await tx.business.saveReminderOccurrence(next);await this.event(tx,context,intention,'reminder_occurrence.resolved.v1',{rule,base_version:occurrence.version,occurrence:resolved,...(next?{next}:{})});return {occurrence:resolved,...(next?{next}:{})};
    }));
  }
  async stop(context:BusinessContext,intention:string,id:string,expectedVersion:number){
    this.authorize(context,'settings.manage');return this.transaction((tx)=>this.replay(tx,context,intention,{kind:'reminder.stop',id,expectedVersion},async()=>{
      const rule=await tx.business.reminder(id);if(!rule)throw new ApplicationError('REMINDER_NOT_FOUND','Lembrete não encontrado.','not_found');if(!rule.active||rule.frequency==='once')throw businessConflict('REMINDER_SERIES_STOPPED','Esta série já foi interrompida ou não se repete.');if(rule.version!==expectedVersion)throw businessConflict('REMINDER_VERSION_CONFLICT','O lembrete mudou. Atualize a agenda e revise os dados.');
      const next={...rule,active:false,version:rule.version+1};await tx.business.saveReminder(next);await this.event(tx,context,intention,'bill_reminder.stopped.v1',{base_version:rule.version,rule:next});return {rule:next};
    }));
  }
}
