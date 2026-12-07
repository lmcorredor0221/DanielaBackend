# Índice de actividades

Generado de `tasks.jsonl`. Los campos completos, incluyendo acción, prerrequisitos, aceptación y recuperación, están en ese archivo. Todos los estados iniciales son PENDING; este índice no certifica ejecución.

| ID | Paquete | Objetivo | Dependencias | Efecto | Máx. min |
|---|---|---|---|---|---:|
| A01 | P00 | Registrar alcance aprobado | — | approval | 10 |
| I01 | P00 | Congelar inventario de fuentes | — | read | 10 |
| I02 | P00 | Revalidar estado Azure | — | read | 15 |
| I03 | P00 | Capturar DNS y estado correo | — | read | 15 |
| B01 | P01 | Conciliar ramas de producto y Azure | A01, I01 | local | 45 |
| B02 | P01 | Cerrar gates pendientes de baseline | B01 | local | 60 |
| B03 | P01 | Sellar candidato Ruwa | A01, I01 | git-write | 20 |
| C01 | P02 | Cotizar topología completa | I02 | read | 20 |
| C02 | P02 | Fijar mapa definitivo de recursos | A01, C01 | local | 20 |
| C03 | P02 | Preparar IaC incremental | C02 | local | 45 |
| C04 | P02 | Revisar what-if de infraestructura | C03 | read | 20 |
| N01 | P03 | Aprovisionar VNet y subnets | A01, C04 | cloud | 20 |
| N02 | P03 | Aprovisionar entorno ACA permanente | N01 | cloud | 30 |
| N03 | P03 | Preparar ruta privada PostgreSQL | N01 | cloud | 30 |
| N04 | P03 | Preparar share definitivo | C02, N01 | cloud | 30 |
| N05 | P03 | Crear registry privado | C02, C04 | cloud | 20 |
| N06 | P03 | Preparar observabilidad y alertas | N02, C02 | cloud | 20 |
| S01 | P04 | Mapear secretos sin leer valores | I02, C02 | read | 15 |
| S02 | P04 | Asignar identidades de runtime | S01, N02, N05 | cloud | 25 |
| S03 | P04 | Registrar montaje Files en nuevo entorno | N04, N02 | cloud | 20 |
| D01 | P05 | Clasificar compatibilidad de migraciones | B02 | local | 45 |
| D02 | P05 | Ensayar migración PG16 desechable | D01 | local | 60 |
| D03 | P05 | Preparar ejecutor SQL privado | N03, S02, D02 | cloud | 30 |
| D04 | P05 | Encender PG y probar TLS privado | D03 | cloud | 25 |
| D05 | P05 | Validar roles y backup previo | D04 | db | 25 |
| D06 | P05 | Aplicar migraciones aprobadas | D05, D02 | db | 45 |
| D07 | P05 | Comprobar permisos efectivos | D06 | db | 25 |
| D08 | P05 | Aplicar bootstrap mínimo | D07 | db | 30 |
| R01 | P06 | Adaptar transporte del plano de control | B02, C02 | local | 60 |
| R02 | P06 | Revisar imagen final de producción | B02 | local | 45 |
| R03 | P06 | Definir perfiles de colas | B02, D07 | local | 30 |
| R04 | P06 | Versionar configuración runtime | R01, R02, R03, S01 | local | 30 |
| G01 | P07 | Preparar CI de release Daniela | R04, N05 | local | 60 |
| G02 | P07 | Preparar entrega frontend independiente | G01 | local | 45 |
| G03 | P07 | Preparar CI de Ruwa | B03 | local | 30 |
| G04 | P07 | Configurar permisos de entrega Daniela | A01, G01, G02, S02 | cloud | 30 |
| V01 | P08 | Construir candidato Daniela una vez | R05, G04, D08 | artifact | 45 |
| V02 | P08 | Construir artifact Ruwa | G03, G05 | artifact | 20 |
| P01 | P09 | Publicar plano de control interno | V01, R04, D08 | deploy | 25 |
| P02 | P09 | Publicar API integrada | P01, V01, S03 | deploy | 25 |
| P03 | P09 | Publicar worker institucional | P02, R03 | deploy | 25 |
| P04 | P09 | Publicar worker de probes | P03, R03 | deploy | 25 |
| P05 | P09 | Publicar landing en hostname Azure | V02 | deploy | 20 |
| H01 | P10 | Capturar validación de dominio Daniela | P02, I03 | cloud | 20 |
| H02 | P10 | Aplicar DNS Daniela autorizado | H01, A01 | dns | 30 |
| H03 | P10 | Vincular TLS Daniela | H02 | cloud | 30 |
| H04 | P10 | Validar login y mismo origen | H03, P04 | app-test | 30 |
| H05 | P10 | Validar operación multitenant | H04 | app-test | 40 |
| H06 | P10 | Validar trabajo institucional | H05, P03 | app-test | 30 |
| H07 | P10 | Validar probe IA real autorizado | H04, P04 | live-ai | 20 |
| H08 | P10 | Validar persistencia tras reemplazo | H06 | app-test | 25 |
| H09 | P10 | Probar buzón corporativo | H03, L03, A01 | mail | 20 |
| Q01 | P11 | Ensayar rollback de aplicaciones | H08, P05, L03 | deploy | 40 |
| Q02 | P11 | Ensayar restauración de datos | D08, H08 | db | 60 |
| Q03 | P11 | Sellar release y evidencia | Q01, Q02, H07, H09, N06 | git-write | 20 |
| Q04 | P11 | Validar rutina del siguiente evolutivo | Q03 | local | 20 |
| G05 | P07 | Configurar permisos de entrega Ruwa | A01, G03 | cloud | 30 |
| L01 | P10 | Capturar validación dominios landing | P05, I03 | cloud | 20 |
| L02 | P10 | Aplicar DNS landing autorizado | L01, A01 | dns | 30 |
| L03 | P10 | Vincular TLS landing y redirect | L02 | cloud | 30 |
| R05 | P06 | Sellar candidato operativo después de adaptaciones | R04, G04 | git-write | 60 |
