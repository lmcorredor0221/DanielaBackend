# Gráficas de funciones en el taller

Partida local de 14 de diciembre de 2026. Backend 111db8f9, frontend 463f83fb.
Alcance de lectura y comparación. Se conserva la producción de dibujos por el estudiante para una fase posterior.

- REUSE. Mantener versionado, control de institución y permisos, revisión de borrador, reparación por componente y política de intentos. Sin migraciones ni IA o correo reales en pruebas.
- FOCAL. Probar contratos de gráficas, ejes, proyección pública, detector de referencia, matemáticas, formatos y regresión de tablas y ayudas. Compilar paquetes, API y web.
- INTEGRATION. Verificar el turno de autoría con modelo simulado, corrección por componente, aprobación y vista previa. Verificar las preguntas 1 y 4 con copia en memoria de la versión local, mantener controles 2, 3 y 5. Probar edición manual, IA y vista del alumno con Chromium. Usar PostgreSQL desechable para pruebas con escritura.
- RELEASE. Comprobar que el par que se envía a Azure solo agrega esta funcionalidad al par desplegado. No introducir la migración 0139 ni purgar registros. Verificar artefacto, revisión y disponibilidad. Conservar versión histórica de cada sesión.
