import { parentPort, workerData } from 'node:worker_threads';
import yauzl from 'yauzl';
import mammoth from 'mammoth';
import { DEFAULT_DOCUMENT_POLICY } from './document-policy.js';

export interface ExtractionWorkerInput {
  buffer: Buffer;
  fileName: string;
  isPdf: boolean;
  isDocx: boolean;
  isText: boolean;
  maxPdfPages?: number;
  maxUncompressedBytes?: number;
  maxCompressionRatio?: number;
  streamUnits?: boolean;
  startUnit?: number;
  maxExtractedCharacters?: number;
  maxUnitCharacters?: number;
  pageTimeoutMs?:number;
  jobTimeoutMs?:number;
}
export interface DocumentUnit { index:number; total:number; kind:'PAGE'|'BLOCK'; text:string; issue?:string; }

export interface ExtractionWorkerResult {
  success: boolean;
  text?: string;
  markdownText?: string;
  textExtractor?: string;
  pageCount?: number;
  error?: string;
  errorCode?: string;
  unitCount?: number;
  extractedCharacters?: number;
}

const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_COMPRESSION_RATIO = 100; // 100:1
const MAX_PDF_PAGES = DEFAULT_DOCUMENT_POLICY.maxPdfPages;

/**
 * Inspecciona un archivo ZIP/DOCX con yauzl para verificar que no sea un zip-bomb
 * antes de descomprimir cualquier entrada.
 */
function inspectZipBomb(buffer: Buffer, maxBytes: number, maxRatio: number): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err) {
        return reject(new Error(`Estructura DOCX/ZIP corrupta o inválida: ${err.message}`));
      }
      if (!zipfile) {
        return reject(new Error('No se pudo inicializar lector ZIP'));
      }

      let totalUncompressed = 0;

      zipfile.readEntry();

      zipfile.on('entry', (entry) => {
        // Chequeo de ratio individual si compressedSize > 0
        if (entry.compressedSize > 0) {
          const ratio = entry.uncompressedSize / entry.compressedSize;
          if (ratio > maxRatio && entry.uncompressedSize > 1024 * 1024) {
            zipfile.close();
            return reject(new Error(`Posible zip-bomb detectado: ratio de compresión sospechoso (${ratio.toFixed(1)}:1 en ${entry.fileName})`));
          }
        }

        // Chequeo de tamaño de entrada individual
        if (entry.uncompressedSize >= 1024 * 1024 * 1024) { // >= 1 GB
          zipfile.close();
          return reject(new Error(`Posible zip-bomb detectado: entrada ${entry.fileName} excede 1 GB descomprimido`));
        }

        totalUncompressed += entry.uncompressedSize;
        if (totalUncompressed > maxBytes) {
          zipfile.close();
          return reject(new Error(`Documento excede el límite de tamaño descomprimido permitido (${Math.round(totalUncompressed / 1024 / 1024)} MB > ${Math.round(maxBytes / 1024 / 1024)} MB)`));
        }

        zipfile.readEntry();
      });

      zipfile.on('end', () => {
        resolve();
      });

      zipfile.on('error', (zipErr) => {
        reject(zipErr);
      });
    });
  });
}

/**
 * Procesa la extracción de texto según el tipo de documento.
 */
export async function extractDocumentText(data: ExtractionWorkerInput, emit?: (unit:DocumentUnit)=>Promise<void>): Promise<ExtractionWorkerResult> {
  const {
    buffer: rawBuffer,
    fileName,
    isPdf,
    isDocx,
    isText,
    maxPdfPages = MAX_PDF_PAGES,
    maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES,
    maxCompressionRatio = MAX_COMPRESSION_RATIO
  } = data;

  // Asegurar que buffer sea una instancia real de Buffer (al transferir por workerData puede llegar como Uint8Array)
  const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  let characters=0;
  const accept=async(unit:DocumentUnit)=>{
    if(process.memoryUsage().rss>512*1024*1024)throw Object.assign(new Error('El lector alcanzó el presupuesto de memoria. Se conserva el avance confirmado.'),{code:'DOCUMENT_MEMORY_LIMIT'});
    characters+=unit.text.length;
    if(unit.text.length>(data.maxUnitCharacters??DEFAULT_DOCUMENT_POLICY.maxUnitCharacters)||characters>(data.maxExtractedCharacters??DEFAULT_DOCUMENT_POLICY.maxExtractedCharacters))
      throw Object.assign(new Error('El texto extraído supera el límite permitido. Se conservó el avance; no se omitió contenido.'),{code:'DOCUMENT_TEXT_LIMIT'});
    if(emit)await emit(unit);
  };
  const blocks=async(text:string,extractor:string):Promise<ExtractionWorkerResult>=>{
    if(text.length>(data.maxExtractedCharacters??DEFAULT_DOCUMENT_POLICY.maxExtractedCharacters))throw Object.assign(new Error('El texto extraído supera el límite permitido.'),{code:'DOCUMENT_TEXT_LIMIT'});
    const parts=text.match(/[\s\S]{1,16000}/gu)||[];
    for(let i=(data.startUnit||1)-1;i<parts.length;i++)await accept({index:i+1,total:parts.length,kind:'BLOCK',text:parts[i]});
    return {success:true,text:data.streamUnits?undefined:text,markdownText:data.streamUnits?undefined:text,textExtractor:extractor,unitCount:parts.length,extractedCharacters:text.length};
  };

  try {
    if (isDocx) {
      // 1. Validar yauzl zip-bomb defense
      await inspectZipBomb(buffer, maxUncompressedBytes, maxCompressionRatio);

      // 2. Extraer texto limpio con mammoth
      const mammothResult = await mammoth.extractRawText({ buffer });
      const extractedText = (mammothResult.value || '').trim();

      return blocks(extractedText,'mammoth-docx-worker');
    }

    if (isPdf) {
      if (buffer.length < 4 || buffer.subarray(0, 4).toString('ascii') !== '%PDF') {
        return {
          success: false,
          error: 'Formato no admitido o documento ilegible: encabezado PDF inválido.',
          errorCode: 'INVALID_PDF_HEADER'
        };
      }
      if (!buffer.includes(Buffer.from('endobj'))) {
        return {
          success: false,
          error: 'Formato no admitido o documento ilegible: estructura de objetos PDF corrupta o incompleta.',
          errorCode: 'CORRUPT_PDF_STRUCTURE'
        };
      }

      const pdfMod: any = await import('pdf-parse');
      const PDFParseClass = pdfMod.PDFParse || pdfMod.default?.PDFParse;

      if (typeof PDFParseClass === 'function') {
        const parser = new PDFParseClass({ data: buffer });
        try {
          const info = await parser.getInfo();
          const totalPages = info?.total || 1;
          if (totalPages > maxPdfPages) {
            return {
              success: false,
              error: `El documento PDF excede el tope de ${maxPdfPages} páginas (contiene ${totalPages} páginas).`,
              errorCode: 'PDF_PAGE_LIMIT_EXCEEDED'
            };
          }

          const accumulated:string[]=[];
          for(let page=data.startUnit||1;page<=totalPages;page++){
            const result=await parser.getText({partial:[page],pageJoiner:''});
            const text=String(result.pages?.[0]?.text||'').replace(/\r\n?/g,'\n').normalize('NFC').trim();
            await accept({index:page,total:totalPages,kind:'PAGE',text,issue:text.length<20?'TEXT_REVIEW_REQUIRED':undefined});
            if(!data.streamUnits)accumulated.push(text);
          }
          const text=data.streamUnits?undefined:accumulated.join('\n\n');
          return {
            success: true,
            text,
            markdownText: text,
            textExtractor: 'pdf-parse-v2-worker',
            pageCount: totalPages,unitCount:totalPages,extractedCharacters:characters
          };
        } finally {
          if (typeof parser.destroy === 'function') {
            await parser.destroy();
          }
        }
      } else {
        if(data.streamUnits)return {success:false,error:'Esta versión del extractor no admite procesamiento por páginas.',errorCode:'DOCUMENT_EXTRACTOR_VERSION_UNSUPPORTED'};
        const parseFn = typeof pdfMod.default === 'function' ? pdfMod.default : pdfMod;
        const result = await parseFn(buffer, { max: maxPdfPages });
        const text = String(result?.text || '').trim();
        const totalPages = result?.numpages || 1;

        if (totalPages > maxPdfPages) {
          return {
            success: false,
            error: `El documento PDF excede el tope de ${maxPdfPages} páginas (contiene ${totalPages} páginas).`,
            errorCode: 'PDF_PAGE_LIMIT_EXCEEDED'
          };
        }

        return {
          success: true,
          text,
          markdownText: text,
          textExtractor: 'pdf-parse-v1-worker',
          pageCount: totalPages
        };
      }
    }

    if (isText) {
      // Verificar que no contenga bytes nulos (binario disfrazado)
      if (buffer.includes(0)) {
        return {
          success: false,
          error: 'Formato no admitido o documento ilegible: contiene caracteres nulos de archivo binario.',
          errorCode: 'BINARY_CONTENT'
        };
      }

      const text = buffer.toString('utf-8').replace(/\r\n?/g,'\n').normalize('NFC').trim();
      return blocks(text,'utf8-text-worker');
    }

    return {
      success: false,
      error: 'Formato no admitido o documento ilegible. Sube un archivo PDF, DOCX, TXT o Markdown.',
      errorCode: 'UNSUPPORTED_FORMAT'
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Error en extracción de documento',
      errorCode: err.code || (/PasswordException|password/i.test(String(err.name)+' '+String(err.message))?'PDF_PASSWORD_REQUIRED':/InvalidPDFException|FormatError/.test(String(err.name))?'CORRUPT_PDF_STRUCTURE':'EXTRACTION_ERROR')
    };
  }
}

// Si se ejecuta dentro de un Worker thread de Node.js
if (parentPort && workerData) {
  const sendUnit=(unit:DocumentUnit)=>new Promise<void>((resolve,reject)=>{
    parentPort!.once('message',(ack)=>ack?.ok?resolve():reject(Object.assign(new Error(ack?.error||'No se confirmó la página.'),{code:ack?.code||'UNIT_NOT_CONFIRMED'})));
    parentPort!.postMessage({type:'unit',unit});
  });
  extractDocumentText(workerData as ExtractionWorkerInput,sendUnit)
    .then((result) => {
      parentPort!.postMessage(result);
    })
    .catch((err) => {
      parentPort!.postMessage({
        success: false,
        error: err.message || 'Error crítico en worker de extracción',
        errorCode: 'WORKER_CRITICAL_ERROR'
      });
    });
}

// A process boundary also isolates native PDF libraries (Windows canvas bindings).
if (!parentPort && process.send && process.env.DANIELA_DOCUMENT_CHILD==='1') {
  process.once('message', (input:ExtractionWorkerInput) => {
    const emit=(unit:DocumentUnit)=>new Promise<void>((resolve,reject)=>{
      process.once('message',(ack:any)=>ack?.ok?resolve():reject(new Error('No se confirmó la unidad.')));
      process.send!({type:'unit',unit});
    });
    extractDocumentText(input,emit).then(result=>process.send!({...result,metrics:process.memoryUsage()}));
  });
}
