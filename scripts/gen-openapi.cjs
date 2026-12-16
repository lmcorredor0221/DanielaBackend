const fs = require('fs');
const path = require('path');

process.env.SUPPRESS_LISTEN = 'true';

const ROOT = path.resolve(__dirname, '..');
const DOCS_API_DIR = path.join(ROOT, 'docs', 'api');
const OUTPUT_YAML = path.join(DOCS_API_DIR, 'openapi.yaml');
const OUTPUT_JSON = path.join(DOCS_API_DIR, 'openapi.json');

async function generateOpenApi() {
  if (!fs.existsSync(DOCS_API_DIR)) {
    fs.mkdirSync(DOCS_API_DIR, { recursive: true });
  }

  // Cargar registro de rutas compiladas
  const routeRegistryPath = path.join(ROOT, 'apps', 'api', 'dist', 'routes', 'route-registry.js');
  if (!fs.existsSync(routeRegistryPath)) {
    console.error(`[gen-openapi] Error: ${routeRegistryPath} no existe. Ejecuta primero 'node scripts/exec/run.cjs build api --only'.`);
    process.exit(1);
  }

  // Documentation generation needs route definitions, not server startup or .env.
  // Use the server's explicit route imports so unused modules are not advertised.
  const serverPath = path.join(ROOT, 'apps', 'api', 'dist', 'server.js');
  const serverSource = fs.readFileSync(serverPath, 'utf8');
  const imports = [...serverSource.matchAll(/from ['"]\.\/routes\/([^'"]+\.routes\.js)['"]/g)];
  if (!imports.length) throw new Error('No se encontraron rutas compiladas; genera el build antes de OpenAPI.');
  for (const [, routeFile] of imports) {
    const routePath = path.join(ROOT, 'apps', 'api', 'dist', 'routes', routeFile);
    await import(require('node:url').pathToFileURL(routePath).href);
  }
  // The internal metrics endpoint is registered through observability/index,
  // not through the routes directory, but it is part of the application route
  // registry and must remain represented in the canonical contract.
  const observabilityPath = path.join(ROOT, 'apps', 'api', 'dist', 'observability', 'index.js');
  if (fs.existsSync(observabilityPath)) {
    await import(require('node:url').pathToFileURL(observabilityPath).href);
  }

  // Importar dinámicamente el registro de rutas
  const { ROUTES } = await import('file:///' + routeRegistryPath.replace(/\\/g, '/'));

  console.log(`[gen-openapi] Procesando ${ROUTES.length} rutas registradas en el sistema...`);

  const paths = {};

  for (const def of ROUTES) {
    const rawPath = def.fullPath || `/api/v1${def.path}`;
    // Convertir parámetros estilo express (:id) al estándar OpenAPI ({id})
    const openApiPath = rawPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');

    if (!paths[openApiPath]) {
      paths[openApiPath] = {};
    }

    const method = def.method.toLowerCase();

    // Deducir tag por segmento de URL
    const segments = openApiPath.replace(/^\/api\/v1\//, '').split('/');
    const moduleTag = segments[0] ? segments[0].charAt(0).toUpperCase() + segments[0].slice(1) : 'General';

    // Parámetros de ruta
    const pathParamMatches = [...rawPath.matchAll(/:([a-zA-Z0-9_]+)/g)];
    const parameters = pathParamMatches.map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: `Identificador de ${m[1]}`
    }));

    // Parámetros de query si hay esquema
    if (def.schema && def.schema.query) {
      parameters.push({
        name: 'query',
        in: 'query',
        required: false,
        schema: { type: 'object' },
        description: 'Parámetros de consulta'
      });
    }

    const operation = {
      summary: def.summary || `${method.toUpperCase()} ${openApiPath}`,
      description: `Permiso requerido: ${def.permission}`,
      tags: [moduleTag],
      security: def.permission === 'public' ? [] : [{ BearerAuth: [] }],
      parameters: parameters.length > 0 ? parameters : undefined,
      responses: {
        '200': {
          description: 'Operación exitosa',
          content: {
            'application/json': {
              schema: { type: 'object' }
            }
          }
        },
        '400': {
          description: 'Datos inválidos o error de validación (RFC 7807 Problem Details)',
          content: {
            'application/problem+json': {
              schema: { $ref: '#/components/schemas/ProblemDetails' }
            }
          }
        },
        '401': {
          description: 'No autenticado o token inválido',
          content: {
            'application/problem+json': {
              schema: { $ref: '#/components/schemas/ProblemDetails' }
            }
          }
        },
        '403': {
          description: 'Permiso insuficiente o acceso denegado por RBAC / aislamiento multi-tenant',
          content: {
            'application/problem+json': {
              schema: { $ref: '#/components/schemas/ProblemDetails' }
            }
          }
        },
        '429': {
          description: 'Límite de peticiones excedido (Rate Limit)',
          content: {
            'application/problem+json': {
              schema: { $ref: '#/components/schemas/ProblemDetails' }
            }
          }
        },
        '500': {
          description: 'Error interno del servidor',
          content: {
            'application/problem+json': {
              schema: { $ref: '#/components/schemas/ProblemDetails' }
            }
          }
        }
      }
    };

    if (def.jsonLimitBytes !== undefined) {
      operation.responses['413'] = {
        description: 'El JSON supera el límite de ' + def.jsonLimitBytes + ' bytes.',
        content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } }
      };
    }

    // Preserve explicit contracts for sensitive or compatibility-critical responses.
    // Runtime response validation remains owned by the route/service contract.
    if (def.schema?.openapiResponses && typeof def.schema.openapiResponses === 'object') {
      Object.assign(operation.responses, def.schema.openapiResponses);
    }

    if (['post', 'put', 'patch'].includes(method) && def.noRequestBody !== true) {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              description: 'Cuerpo de la petición validado con Zod'
            }
          }
        }
      };
    }

    paths[openApiPath][method] = operation;
  }

  const openApiDoc = {
    openapi: '3.1.0',
    info: {
      title: 'Plataforma Pedagógica y Tutor Cognitivo API',
      version: '1.0.0',
      description: 'Especificación canónica OpenAPI 3.1.0 para los endpoints /api/v1 de la Plataforma Pedagógica.',
      contact: {
        name: 'Soporte de Arquitectura Plataforma',
        email: 'arquitectura@plataforma.edu.co'
      }
    },
    servers: [
      {
        url: 'http://localhost:3000',
        description: 'Servidor local de desarrollo'
      }
    ],
    paths,
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Token JWT firmado con EdDSA (Ed25519) emitido tras autenticación'
        }
      },
      schemas: {
        ProblemDetails: {
          type: 'object',
          properties: {
            type: { type: 'string', example: 'about:blank' },
            title: { type: 'string', example: 'Bad Request' },
            status: { type: 'integer', example: 400 },
            detail: { type: 'string', example: 'Los datos suministrados no cumplen con el esquema requerido.' },
            code: { type: 'string', example: 'VALIDATION_FAILED' },
            correlationId: { type: 'string', example: 'req_123456789' },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  message: { type: 'string' }
                }
              }
            }
          },
          required: ['type', 'title', 'status', 'detail']
        }
      }
    }
  };

  // Serializar a JSON
  fs.writeFileSync(OUTPUT_JSON, JSON.stringify(openApiDoc, null, 2), 'utf8');

  // Serializar a YAML (convertidor limpio estructurado)
  function jsonToYaml(obj, indent = 0) {
    const spaces = ' '.repeat(indent);
    let yaml = '';

    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (typeof item === 'object' && item !== null) {
          yaml += `${spaces}-\n${jsonToYaml(item, indent + 2)}`;
        } else {
          yaml += `${spaces}- ${JSON.stringify(item)}\n`;
        }
      }
    } else if (typeof obj === 'object' && obj !== null) {
      for (const [key, value] of Object.entries(obj)) {
        if (value === undefined) continue;
        if (typeof value === 'object' && value !== null) {
          if (Array.isArray(value) && value.length === 0) {
            yaml += `${spaces}${key}: []\n`;
          } else if (Object.keys(value).length === 0) {
            yaml += `${spaces}${key}: {}\n`;
          } else {
            yaml += `${spaces}${key}:\n${jsonToYaml(value, indent + 2)}`;
          }
        } else if (typeof value === 'string' && value.includes('\n')) {
          yaml += `${spaces}${key}: |-\n`;
          for (const line of value.split('\n')) {
            yaml += `${spaces}  ${line}\n`;
          }
        } else {
          yaml += `${spaces}${key}: ${JSON.stringify(value)}\n`;
        }
      }
    } else {
      yaml += `${spaces}${JSON.stringify(obj)}\n`;
    }

    return yaml;
  }

  const yamlContent = jsonToYaml(openApiDoc);
  fs.writeFileSync(OUTPUT_YAML, yamlContent, 'utf8');

  console.log(`[gen-openapi] ✅ Especificación OpenAPI generada exitosamente en:\n  - ${OUTPUT_YAML}\n  - ${OUTPUT_JSON}`);
}

generateOpenApi().catch((err) => {
  console.error('[gen-openapi] Error inesperado:', err);
  process.exit(1);
});
