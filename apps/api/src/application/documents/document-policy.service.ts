import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { DocumentPolicySchema } from './document-policy.js';
export class DocumentPolicyService {
  constructor(private pool:pg.Pool){}
  async get(tenantId:string){return withTenant(this.pool,tenantId,async c=>{
    const row=(await c.query('SELECT document_policy,document_policy_revision FROM academic_tenant_settings WHERE tenant_id=$1',[tenantId])).rows[0];
    return {revision:row?.document_policy_revision||1,policy:DocumentPolicySchema.parse(row?.document_policy||{})};
  });}
  async save(tenantId:string,actorId:string,revision:number,input:unknown){
    const policy=DocumentPolicySchema.parse(input);
    return withTenant(this.pool,tenantId,async c=>{
      await c.query('INSERT INTO academic_tenant_settings(tenant_id) VALUES($1) ON CONFLICT DO NOTHING',[tenantId]);
      const row=(await c.query('UPDATE academic_tenant_settings SET document_policy=$3,document_policy_revision=document_policy_revision+1,updated_at=$4 WHERE tenant_id=$1 AND document_policy_revision=$2 RETURNING document_policy_revision',[tenantId,revision,policy,Date.now()])).rows[0];
      if(!row)throw Object.assign(new Error('La política cambió. Recarga antes de guardar.'),{status:409,code:'DOCUMENT_POLICY_CONFLICT'});
      return {revision:row.document_policy_revision,policy};
    });
  }
}
