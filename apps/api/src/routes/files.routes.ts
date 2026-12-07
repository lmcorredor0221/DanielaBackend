import { Router } from 'express';
import busboy from 'busboy';
import path from 'node:path';
import crypto from 'node:crypto';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import {
  LocalDiskBlobStore,
  detectMimeFromBuffer,
  encryptBuffer,
  decryptBuffer,
  generateSignedDownloadToken,
  verifySignedDownloadToken
} from '../application/files/index.js';
import { config } from '../config.js';
import { CourseKnowledgeService } from '../application/course-knowledge.service.js';

export const filesRouter = Router();

// Directorio base para el almacenamiento seguro
export const STORAGE_DIR = process.env.BLOB_STORAGE_PATH || path.resolve(process.cwd(), 'storage/blobs');
export const blobStore = new LocalDiskBlobStore(STORAGE_DIR);

defineRoute(filesRouter, {
  method:'get', path:'/admin', fullPath:'/api/v1/files/admin',
  summary:'Listar archivos del tenant para administración', permission:'settings:read',
  handler:async(req,res,next)=>{
    try{
      if(req.principal?.role!=='admin'){res.status(403).json({error:'Sólo administración puede listar el almacenamiento institucional.'});return;}
      const files=await withTenant(getDbPool(),req.principal.tenantId,async client=>(await client.query(
        `SELECT id,filename,mime_type,size_bytes,uploaded_by,created_at FROM files
         WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 500`,[req.principal!.tenantId])).rows);
      res.json({success:true,files:files.map(f=>({id:f.id,filename:f.filename,mimeType:f.mime_type,sizeBytes:Number(f.size_bytes),uploadedBy:f.uploaded_by,createdAt:Number(f.created_at)}))});
    }catch(error){next(error)}
  }
});

// Límites por tipo de archivo (en bytes)
const SIZE_LIMITS: Record<string, number> = {
  'application/pdf': 10 * 1024 * 1024, // 10 MB para documentos
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 10 * 1024 * 1024,
  'image/png': 5 * 1024 * 1024,        // 5 MB para imágenes
  'image/jpeg': 5 * 1024 * 1024,
  'image/webp': 5 * 1024 * 1024,
  'text/plain': 2 * 1024 * 1024,       // 2 MB para texto / markdown
  'text/markdown': 2 * 1024 * 1024,
  'text/x-markdown': 2 * 1024 * 1024,
  DEFAULT: 5 * 1024 * 1024
};

// Cuota máxima de almacenamiento por tenant (ej. 250 MB para piloto)
const TENANT_STORAGE_QUOTA_BYTES = 250 * 1024 * 1024;

/**
 * 1. POST /upload
 * Subida multipart en streaming con busboy, verificación de firma mágica, cuotas y cifrado en reposo.
 */
defineRoute(filesRouter, {
  method: 'post',
  path: '/upload',
  fullPath: '/api/v1/files/upload',
  summary: 'Subir archivo cifrado en reposo con validación MIME real y cuota por tenant',
  permission: 'file:upload',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || 'system';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const contentType = req.headers['content-type'] || '';
      if (!contentType.includes('multipart/form-data')) {
        res.status(400).json({ error: 'Se requiere Content-Type multipart/form-data' });
        return;
      }

      const pool = getDbPool();

      // 1. Verificar cuota de almacenamiento del tenant
      const totalUsedBytes = await withTenant(pool, tenantId, async (client) => {
        const qRes = await client.query(
          `SELECT COALESCE(SUM(size_bytes), 0)::bigint as total_used
           FROM files
           WHERE tenant_id = $1;`,
          [tenantId]
        );
        return Number(qRes.rows[0]?.total_used) || 0;
      });

      if (totalUsedBytes >= TENANT_STORAGE_QUOTA_BYTES) {
        res.status(413).json({
          error: 'Cuota de almacenamiento del tenant excedida (límite: 250 MB).'
        });
        return;
      }

      const bb = busboy({ headers: req.headers });
      let fileProcessed = false;
      let errorOccurred = false;

      bb.on('file', (_name, fileStream, info) => {
        const { filename, mimeType: claimedMime } = info;
        const chunks: Buffer[] = [];
        let bytesRead = 0;
        const maxAllowed = SIZE_LIMITS[claimedMime] || SIZE_LIMITS.DEFAULT;

        fileStream.on('data', (data: Buffer) => {
          bytesRead += data.length;
          if (bytesRead > maxAllowed && !errorOccurred) {
            errorOccurred = true;
            fileStream.resume(); // descartar el resto
            if (!res.headersSent) {
              res.status(413).json({
                error: `El archivo supera el límite permitido de ${(maxAllowed / (1024 * 1024)).toFixed(1)} MB para su tipo.`
              });
            }
            return;
          }
          if (!errorOccurred) {
            chunks.push(data);
          }
        });

        fileStream.on('end', async () => {
          if (errorOccurred) return;
          try {
          const rawBuffer = Buffer.concat(chunks);

          // 2. Validación de tipo MIME real por firma mágica
          const magicRes = detectMimeFromBuffer(rawBuffer, claimedMime);
          if (!magicRes.valid) {
            errorOccurred = true;
            res.status(415).json({
              error: 'Tipo de archivo no permitido o contenido inconsistente con el MIME declarado.'
            });
            return;
          }

          // 3. Cifrado de aplicación en reposo (AES-256-GCM)
          const encryptedBuffer = encryptBuffer(rawBuffer);

          const fileId = `fl_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const storageKey = `tenant_${tenantId}/${fileId}.enc`;

          // 4. Guardar blob y metadatos como una operación compensatoria.
          const checksum = crypto.createHash('sha256').update(rawBuffer).digest('hex');
          const courseSubjectId=String(req.query.courseSubjectId||'').trim();
          const courseOfferingId=String(req.query.offeringId||'').trim()||undefined;
          const principal=req.principal;
          let coursePrincipal:{tenantId:string;userId:string;role:string}|null=null;
          let existingCourseFile:any=null;
          if(courseSubjectId){
            if(!principal)throw Object.assign(new Error('Se requiere una sesión docente para cargar al repositorio del curso.'),{status:401,code:'UNAUTHENTICATED'});
            coursePrincipal={tenantId:principal.tenantId,userId:principal.userId,role:principal.role};
            existingCourseFile=await new CourseKnowledgeService(pool).findCourseFileByHash(
              coursePrincipal,courseSubjectId,checksum,courseOfferingId);
            if(existingCourseFile?.file){
              const expiresAt=Date.now()+15*60*1000,token=generateSignedDownloadToken(existingCourseFile.file.storageKey,expiresAt);
              fileProcessed=true;
              res.status(200).json({success:true,reused:true,courseSource:existingCourseFile.source,
                file:{...existingCourseFile.file,encrypted:true,cipher:'AES-256-GCM',downloadUrl:`/api/v1/files/download/${existingCourseFile.file.id}?token=${encodeURIComponent(token)}`,expiresAt}});
              return;
            }
          }
          else if(courseOfferingId)throw Object.assign(new Error('La edición académica sólo se admite al cargar un archivo del repositorio de una materia.'),{status:400,code:'ACADEMIC_CONTEXT_REQUIRED'});
          await blobStore.put(storageKey, encryptedBuffer);
          try {
            const inserted=await withTenant(pool, tenantId, async (client) => client.query(
              `INSERT INTO files (id, tenant_id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at, sha256,course_subject_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,$10)
               ON CONFLICT (tenant_id,course_subject_id,sha256)
                 WHERE course_subject_id IS NOT NULL AND sha256 IS NOT NULL DO NOTHING
               RETURNING id;`,
              [fileId, tenantId, userId, filename, magicRes.detectedMime, rawBuffer.length, storageKey, Date.now(), checksum,courseSubjectId||null]
            ));
            if(!inserted.rowCount&&courseSubjectId){
              await blobStore.delete(storageKey).catch(()=>{});
              const reused=await new CourseKnowledgeService(pool).findCourseFileByHash(
                coursePrincipal!,courseSubjectId,checksum,courseOfferingId);
              if(!reused?.file)throw Object.assign(new Error('La carga duplicada está en curso. Vuelve a consultar el repositorio antes de intentarlo otra vez.'),{status:409,code:'COURSE_FILE_UPLOAD_CONFLICT'});
              const expiresAt=Date.now()+15*60*1000,token=generateSignedDownloadToken(reused.file.storageKey,expiresAt);
              fileProcessed=true;
              res.status(200).json({success:true,reused:true,courseSource:reused.source,
                file:{...reused.file,encrypted:true,cipher:'AES-256-GCM',downloadUrl:`/api/v1/files/download/${reused.file.id}?token=${encodeURIComponent(token)}`,expiresAt}});
              return;
            }
          } catch (dbErr) {
            await blobStore.delete(storageKey).catch(() => {});
            throw dbErr;
          }

          // 6. Generar URL de descarga firmada con vencimiento (15 minutos)
          const expiresAt = Date.now() + 15 * 60 * 1000;
          const token = generateSignedDownloadToken(storageKey, expiresAt);
          const downloadUrl = `/api/v1/files/download/${fileId}?token=${encodeURIComponent(token)}`;

          fileProcessed = true;
          res.status(201).json({
            success: true,
            file: {
              id: fileId,
              filename,
              mimeType: magicRes.detectedMime,
              sizeBytes: rawBuffer.length,
              sha256: checksum,
              storageKey,
              encrypted: true,
              cipher: 'AES-256-GCM',
              reused:false,
              downloadUrl,
              expiresAt
            }
          });
          } catch (err) {
            errorOccurred = true;
            if (!res.headersSent) next(err);
          }
        });
      });

      bb.on('error', (err) => {
        if (!errorOccurred && !res.headersSent) {
          next(err);
        }
      });

      req.pipe(bb);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 2. GET /download/:id
 * Descarga de archivo verificando token HMAC de descarga y expiración.
 * Descifra al vuelo y entrega el contenido original.
 */
defineRoute(filesRouter, {
  method: 'get',
  path: '/download/:id',
  fullPath: '/api/v1/files/download/:id',
  summary: 'Descargar archivo descifrado usando URL firmada con vencimiento',
  permission: 'public', // La autorización se delega al token HMAC criptográfico firmado
  handler: async (req, res, next) => {
    try {
      const fileId = req.params.id;
      const token = (req.query.token as string) || '';
      const pool = getDbPool();

      // Resolve only the requested file ID through the narrow signed-download
      // capability; the app login does not SELECT the cross-tenant files table.
      const fileRow = await pool.query(
        'SELECT id,tenant_id,filename,mime_type,size_bytes,storage_key,sha256 FROM lookup_signed_file_metadata($1);',
        [fileId]
      );

      if (!fileRow.rows || fileRow.rows.length === 0) {
        res.status(404).json({ error: 'Archivo no encontrado.' });
        return;
      }

      const file = fileRow.rows[0];

      // Verificar token firmado y fecha de caducidad
      const isValidToken = verifySignedDownloadToken(file.storage_key, token);
      if (!isValidToken) {
        res.status(403).json({
          error: 'URL de descarga inválida o expirada.'
        });
        return;
      }

      // Obtener buffer cifrado del blob store
      const encryptedBuffer = await blobStore.get(file.storage_key);

      // Descifrar en memoria
      const decryptedBuffer = decryptBuffer(encryptedBuffer);
      const checksum = crypto.createHash('sha256').update(decryptedBuffer).digest('hex');
      if (file.sha256 && checksum !== file.sha256.trim()) {
        res.status(500).json({ error: 'La verificación de integridad del archivo falló.' });
        return;
      }

      res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.filename)}"`);
      res.setHeader('Content-Length', decryptedBuffer.length);
      res.send(decryptedBuffer);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 3. GET /meta/:id
 * Consulta de metadatos del archivo y generación de nueva URL firmada.
 */
defineRoute(filesRouter, {
  method: 'get',
  path: '/meta/:id',
  fullPath: '/api/v1/files/meta/:id',
  summary: 'Consultar metadatos y renovar URL firmada de descarga',
  permission: 'file:read',
  handler: async (req, res, next) => {
    try {
      const fileId = req.params.id;
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const pool = getDbPool();

      const file = await withTenant(pool, tenantId, async (client) => {
        const r = await client.query(
          `SELECT id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at
           FROM files
           WHERE tenant_id = $1 AND id = $2;`,
          [tenantId, fileId]
        );
        return r.rows[0];
      });

      if (!file) {
        res.status(404).json({ error: 'Archivo no encontrado.' });
        return;
      }

      const userRole = (req.principal?.role || '').toLowerCase();
      const currentUserId = req.principal?.userId;
      const isSuperAdmin = !!req.principal?.isSuperAdmin;

      // Autorización estricta por recurso: IDs válidos de archivos ajenos responden 404 anti-IDOR
      if (userRole !== 'admin' && !isSuperAdmin && file.uploaded_by !== currentUserId) {
        res.status(404).json({ error: 'Archivo no encontrado.' });
        return;
      }

      const expiresAt = Date.now() + 15 * 60 * 1000;
      const token = generateSignedDownloadToken(file.storage_key, expiresAt);
      const downloadUrl = `/api/v1/files/download/${file.id}?token=${encodeURIComponent(token)}`;

      res.json({
        success: true,
        file: {
          id: file.id,
          filename: file.filename,
          mimeType: file.mime_type,
          sizeBytes: Number(file.size_bytes),
          storageKey: file.storage_key,
          downloadUrl,
          expiresAt
        }
      });
    } catch (err) {
      next(err);
    }
  }
});
