# Inventario propuesto: ocho talleres, diez preguntas cada uno

Fecha: 2026-11-21. Enmienda: Trigonometría añadida como octavo taller; los siete anteriores se conservan. **Diseño de contenido, no talleres creados ni revisados por un humano.** Este inventario es la fuente de alcance para [el plan](CIENCIAS-BASICAS-DEMO-PLAN.md). En CB-03 se convertirá a contratos publicables, con currículo, soluciones privadas, ayudas y rúbrica; estas tablas no son archivos de importación listos para usar.

Conciliación 2026-11-23: estas 80 filas se conservan como **blueprint y casos de regresión**. La [matriz de creación y pruebas](CIENCIAS-BASICAS-AUTORIA-Y-PRUEBAS-2026-11-23.md) exige PRE/TRI/DIF mediante asistente IA, MUL/LIN mixtos, ALG/FIS manuales e INT documental. El catálogo final registra el contenido realmente generado/aplicado, su correspondencia con estos IDs y sus variantes justificadas; no se cambia esta tabla para igualarla a salidas del motor. Las soluciones finales se comprueban independientemente y se congelan antes del replay.

Actualización 2026-11-25: aplicar además el [delta vigente de creación/pruebas](CIENCIAS-BASICAS-REPO-2026-11-25.md): wizard, fuentes centrales confirmadas/asociadas, política de recuperación, cuotas y preparación de publicación existentes. En INT/LIN contrastar fórmulas y tablas extraídas con el original; errores de extracción no se resuelven cambiando claves. Casos públicos y competencias canónicas deben verse sin revelar soluciones ni contextos futuros. **Las 80 filas y referencias siguientes permanecen intactas; los talleres aún no se han creado por esta planificación.**

Leyenda del estado actual por familia:

- **A:** verificación del resultado dentro de familias implementadas; cada referencia y sus variantes aún debe pasar el gate de CB-03. No equivale a comprobar todo el procedimiento o la forma solicitada.
- **B:** puede compararse el resultado escalar con la referencia docente, pero la operación del enunciado no está representada por ese spec. Método/interpretación requieren componentes separados.
- **F:** afectado por el defecto de dominios CB-F02; no acomodar la respuesta al parser para ocultarlo.
- **E:** requiere extensión delimitada o revisión docente provisional. No publicarlo como DETERMINISTIC hasta demostrar capacidad.

Las respuestas son propuestas privadas. No deben cargarse como fuentes RAG accesibles al alumno. Los tipos de extensión se describen semánticamente; todavía no son enums válidos de la API. Cada fila representa **una** pregunta, incluso si su respuesta tiene varias componentes.

## CB-ALG — Álgebra elemental

Competencia: operar y transformar expresiones conservando equivalencia y dominio. Objetivos: calcular racionales; justificar transformaciones; resolver ecuaciones y comprobar soluciones. Conceptos: fracción, potencia, distributividad, factorización, ecuación y restricción de dominio.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| ALG01 | Calcula 1/2 + 1/3 y explica el denominador común. | 5/6 | NUMERIC | A |
| ALG02 | Calcula −2² + 3·4 respetando la precedencia. | 8 | NUMERIC | A |
| ALG03 | Reduce 3x + 2x − 4. | 5x−4 | EXPRESSION | A |
| ALG04 | Desarrolla 2(x+3). | 2x+6 | EXPRESSION | A |
| ALG05 | Factoriza x²−9. | (x−3)(x+3) | EXPRESSION; forma factorizada en PROCESS | A |
| ALG06 | Desarrolla (x+1)². | x²+2x+1 | EXPRESSION | A |
| ALG07 | Resuelve 2x+4=10 y conserva tus pasos. | x=3 | EQUATION, variable x | A |
| ALG08 | Resuelve x/2−3=1. | x=8 | EQUATION, variable x | A |
| ALG09 | Simplifica (2x+2)/(2x−4), con x≠2. | (x+1)/(x−2), x≠2 | EXPRESSION; explicación del dominio separada | A |
| ALG10 | Resuelve x²−4=0 y da todas las soluciones reales. | {−2,2} | Conjunto finito de raíces; extensión CB-07 | E |

## CB-PRE — Precálculo: funciones y representaciones

Competencia: interpretar funciones y relacionar representaciones. Objetivos: evaluar/componer/invertir funciones simples; construir una recta; interpretar aproximación y funciones elementales. Conceptos: función, composición, inversa, pendiente, raíz, exponencial y trigonometría.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| PRE01 | Para f(x)=x²−2x+1, calcula f(3). | 4 | NUMERIC, solo resultado de sustitución | B |
| PRE02 | Si f(x)=2x+1 y g(x)=x², expresa f(g(x)). | 2x²+1 | EXPRESSION | A |
| PRE03 | Halla la inversa de f(x)=3x−6. | (x+6)/3 | EXPRESSION | A |
| PRE04 | Calcula la pendiente entre (1,2) y (3,8). | 3 | NUMERIC | B |
| PRE05 | Expresa y como función de x: recta de pendiente 2 que pasa por (0,1). | 2x+1 | EXPRESSION | A |
| PRE06 | Calcula √(16/9) exactamente. | 4/3 | NUMERIC | A |
| PRE07 | Aproxima √2 a tres decimales, redondeando HALF_UP. | 1.414 | NUMERIC; precisión/tolerancia explícitas | A |
| PRE08 | Encuentra x en 2^(x+1)=16 y justifica. | 3 | NUMERIC; no es solucionador exponencial | B |
| PRE09 | Calcula sin(π/2) y explica su interpretación en la circunferencia unitaria. | 1 | NUMERIC; no prueba el argumento trigonométrico | B |
| PRE10 | Simplifica sin²(x)+cos²(x) para x real. | 1 | Identidad trigonométrica, CB-07 | E |

## CB-TRI — Trigonometría

Competencia: interpretar relaciones angulares, razones trigonométricas y sus aplicaciones. Objetivos: convertir grados/radianes; calcular razones y valores notables; reconocer paridad y dominios; resolver una ecuación trigonométrica en un intervalo y modelar una altura. Conceptos: ángulo, radián, triángulo rectángulo, circunferencia unitaria, seno/coseno/tangente, paridad, identidad, periodicidad y restricción de dominio.

Convención: ángulos en radianes salvo indicación explícita de grados. En los ítems B, la comparación del número final no demuestra que el motor evalúe funciones trigonométricas o el procedimiento. Los ítems E requieren CB-07C o revisión docente provisional. No se duplican PRE09/PRE10: permanecen como introducción en Precálculo; aquí se amplía a conversión, paridad, dominios, soluciones y aplicación.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| TRI01 | Convierte 180° a radianes y da el valor exacto. | π rad | Ángulo exacto como múltiplo racional de π, CB-07C | E |
| TRI02 | Convierte π/3 radianes a grados; responde el número de grados. | 60 | NUMERIC; unidad fijada en el enunciado, conversión en PROCESS | B |
| TRI03 | En un triángulo rectángulo 3–4–5, θ tiene cateto opuesto 3 e hipotenusa 5. Calcula sin(θ). | 3/5 | NUMERIC; selección de razón en PROCESS | B |
| TRI04 | Calcula sin(π/6) exactamente. | 1/2 | NUMERIC; no demuestra evaluación simbólica de sin | B |
| TRI05 | Calcula cos(π/3) exactamente. | 1/2 | NUMERIC; no demuestra evaluación simbólica de cos | B |
| TRI06 | Calcula tan(π/4) exactamente. | 1 | NUMERIC; interpretación en PROCESS | B |
| TRI07 | Expresa cos(−x) usando cos(x), para x real. | cos(x) | Identidad de paridad con argumento explícito, CB-07C | E |
| TRI08 | Simplifica (1−cos²(x))/sin(x) conservando las restricciones del dominio original. | sin(x), restringida a sin(x)≠0 (x≠kπ, k entero) | Expresión y dominio explícitos, CB-07C; no igualdad irrestricta | E |
| TRI09 | Resuelve sin(x)=1/2 en 0≤x<2π. Da todas las soluciones. | {π/6,5π/6} | Conjunto de ángulos exactos con intervalo, CB-07C | E |
| TRI10 | A 10 m horizontales de la base de una torre, el ángulo de elevación a la cima es 45°. Sin desnivel ni altura adicional del observador, calcula la altura. | 10 m | QUANTITY; modelo trigonométrico en PROCESS | B |

## CB-DIF — Cálculo diferencial

Competencia: calcular e interpretar tasas de cambio. Objetivos: aplicar suma, producto y cadena; conservar dominio; relacionar derivada con pendiente. Conceptos: derivada, regla de potencia, producto, cociente, cadena y tangente.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| DIF01 | Deriva x³. | 3x² | DERIVATIVE, origen x³ | A |
| DIF02 | Deriva 5x⁴−2x+7. | 20x³−2 | DERIVATIVE | A |
| DIF03 | Deriva (x+1)(x²+1). | 3x²+2x+1 | DERIVATIVE | A |
| DIF04 | Deriva (2x+1)³. | 6(2x+1)² | DERIVATIVE | A |
| DIF05 | Deriva 1/x para x≠0. | −1/x² | DERIVATIVE; CB-F02 | F |
| DIF06 | Deriva (x+1)/(x−1), x≠1. | −2/(x−1)² | DERIVATIVE; mismo patrón de dominio a verificar | F |
| DIF07 | Calcula f′(2) si f(x)=x³. | 12 | NUMERIC; proceso separado | B |
| DIF08 | Expresa la recta tangente a y=x² en x=1. | 2x−1 | EXPRESSION; construcción en PROCESS | A |
| DIF09 | Deriva 3x²−4x+1. | 6x−4 | DERIVATIVE | A |
| DIF10 | Deriva sin(x). | cos(x) | DERIVATIVE fuera del dominio actual; CB-07 | E |

## CB-INT — Cálculo integral

Competencia: obtener y comprobar primitivas y acumulaciones. Objetivos: integrar polinomios; conservar constante/dominio; aplicar condiciones iniciales e interpretar integral definida. Conceptos: primitiva, constante arbitraria, sustitución, integral definida y condición inicial.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| INT01 | Calcula ∫2x dx. | x²+C | INTEGRAL, origen 2x, C obligatoria | A |
| INT02 | Calcula ∫(3x²−4) dx. | x³−4x+C | INTEGRAL | A |
| INT03 | Calcula ∫(x+1)² dx. | x³/3+x²+x+C | INTEGRAL | A |
| INT04 | Calcula ∫5 dx. | 5x+C | INTEGRAL | A |
| INT05 | Calcula ∫6x(x²+1) dx y explica la sustitución. | 3x⁴/2+3x²+C | INTEGRAL; sustitución en PROCESS | A |
| INT06 | Calcula ∫x³ dx. | x⁴/4+C | INTEGRAL | A |
| INT07 | Calcula ∫1/x² dx, x≠0. | −1/x+C | INTEGRAL; dominio CB-F02 a verificar | F |
| INT08 | Calcula ∫ de 0 a 2 de x² dx. | 8/3 | NUMERIC; no hay contrato de integral definida | B |
| INT09 | Halla F(x) si F′(x)=2x y F(0)=3. | x²+3 | EXPRESSION; condiciones en PROCESS | A |
| INT10 | Calcula ∫exp(x) dx. | exp(x)+C | INTEGRAL fuera del dominio actual; CB-07 | E |

## CB-MUL — Cálculo multivariado

Competencia: describir variación y aproximación en varias variables. Objetivos: evaluar funciones, derivar parcialmente, construir gradientes/planos e interpretar acumulaciones. Conceptos: variable independiente, parcial, parcial mixta, gradiente, dirección, plano tangente, punto crítico e integral doble.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| MUL01 | Evalúa f(x,y)=x²+xy+y² en (1,2). | 7 | NUMERIC, solo resultado | B |
| MUL02 | Calcula ∂f/∂x para f=x²y+3y². | 2xy | Parcial polinómica multivariable, CB-06 | E |
| MUL03 | Calcula ∂f/∂y para la misma f. | x²+6y | Parcial polinómica multivariable, CB-06 | E |
| MUL04 | Calcula ∂²f/(∂x∂y) si f=x²y³. | 6xy² | Parcial mixta, orden explícito, CB-06 | E |
| MUL05 | Halla ∇f para f=x²+3y² en orden (x,y). | [2x,6y] | Vector de expresiones multivariables, CB-06 | E |
| MUL06 | Evalúa ese gradiente en (1,2). | [2,12] | Vector ordenado numérico, CB-06 | E |
| MUL07 | Para f=x²+y², calcula Dᵤf(1,2) con u=(3/5,4/5). | 22/5 | NUMERIC; dirección/derivación en PROCESS | B |
| MUL08 | Expresa z del plano tangente a z=x²+y² en (1,1,2). | 2x+2y−2 | EXPRESSION multivariable, CB-06 | E |
| MUL09 | Integra x+y sobre el cuadrado [0,1]×[0,1]. | 1 | NUMERIC; no prueba integral doble | B |
| MUL10 | Encuentra el punto crítico de x²+y²−2x−4y y explica cómo lo obtuviste. | [1,2], orden (x,y) | Vector solución; resolución/justificación separada, CB-06 | E |

## CB-LIN — Álgebra lineal y vectores

Competencia: operar representaciones vectoriales y matriciales simples. Objetivos: combinar vectores, interpretar productos, transformar vectores y resolver un sistema pequeño. Conceptos: dimensión, orden, producto escalar/vectorial, matriz, determinante, inversa y sistema lineal.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| LIN01 | Suma (1,2)+(3,−1). | [4,1] | Vector 2D, CB-06 | E |
| LIN02 | Calcula 2(1,−2). | [2,−4] | Vector 2D, CB-06 | E |
| LIN03 | Calcula (1,2)·(3,4). | 11 | NUMERIC, solo resultado | B |
| LIN04 | Calcula la norma de (3,4). | 5 | NUMERIC, solo resultado | B |
| LIN05 | Suma [[1,2],[0,1]] y [[2,0],[3,4]]. | [[3,2],[3,5]] | Matriz 2×2, CB-06 | E |
| LIN06 | Multiplica [[1,2],[3,4]] por el vector columna [1,2]. | [5,11] | Vector 2D, CB-06 | E |
| LIN07 | Calcula det([[1,2],[3,4]]). | −2 | NUMERIC, solo resultado | B |
| LIN08 | Resuelve x+y=3, x−y=1; entrega (x,y). | [2,1] | Vector solución; no afirmar solver general, CB-06 | E |
| LIN09 | Calcula (1,0,0)×(0,1,0). | [0,0,1] | Vector 3D, CB-06 | E |
| LIN10 | Invierte [[1,1],[0,1]]. | [[1,−1],[0,1]] | Matriz 2×2, CB-06 | E |

## CB-FIS — Física básica: magnitudes y cinemática

Séptimo taller recomendado para ejercitar QUANTITY en ciencias básicas. Competencia: modelar situaciones sencillas con magnitudes y unidades. Objetivos: convertir unidades; aplicar velocidad/aceleración y reconocer dimensiones de fuerza/energía. Toda validación QUANTITY acredita magnitud y unidad finales; la selección de la ley física y el procedimiento se evalúan aparte.

| ID | Enunciado propuesto | Referencia privada | Contrato actual / objetivo | Estado |
|---|---|---|---|---|
| FIS01 | Convierte 250 cm a metros. | 2.5 m | QUANTITY | A |
| FIS02 | Convierte 1.5 kg a gramos. | 1500 g | QUANTITY | A |
| FIS03 | Convierte 2 minutos a segundos. | 120 s | QUANTITY | A |
| FIS04 | Convierte 72 km/h a m/s. | 20 m/s | QUANTITY | A |
| FIS05 | Un móvil avanza a 12 m/s durante 5 s. ¿Qué distancia recorre? | 60 m | QUANTITY | A |
| FIS06 | Recorre 150 m en 30 s a rapidez constante. Calcula la rapidez. | 5 m/s | QUANTITY | A |
| FIS07 | La velocidad cambia de 5 a 20 m/s en 3 s. Calcula aceleración media. | 5 m/s² | QUANTITY | A |
| FIS08 | Desde reposo con aceleración constante 2 m/s², calcula distancia en 3 s. | 9 m | QUANTITY | A |
| FIS09 | Calcula la fuerza neta para 2 kg con aceleración 3 m/s². | 6 N | Unidad N, extensión CB-07 | E |
| FIS10 | Calcula energía cinética de 2 kg a 4 m/s. | 16 J | Unidad J, extensión CB-07 | E |

## Requisitos de cada paquete en CB-03

Diez IDs lógicos estables y correspondencia con IDs reales de actividades. Tres fases de 3/4/3 son una propuesta, no una imposición al diseño por etapas: se admite distribución justificada dentro de los límites del contrato, siempre con diez preguntas. Dificultad gradual, duración propuesta 30–45 minutos, objetivos y criterios alineados. Cada actividad nueva declara `ActivityPlan`, `responseDemand` V2, preparación y contexto previo realmente necesario. Por ítem: enunciado inequívoco, solución privada, referencia/política explícitas, tres pistas propuestas según contrato, un ejemplo análogo, error frecuente, retroalimentación y recomprobación. Las ayudas no añaden exigencias ausentes del enunciado; no incrementan el conteo de diez preguntas.

Proponer `maxPoints=1` por ítem, 10 puntos brutos, conversión por política a 0.0–5.0. V3 para producto atómico; V4 solo si hay al menos dos componentes independientes, con pesos que sumen 10000. RESULT 5000 / PROCESS 3000 / EXPLANATION 2000 es una opción cuando los tres son exigidos, no un reparto global. OPTIONAL/NOT_REQUIRED no penalizan por ausencia; el producto de `responseDemand` es texto descriptivo, no un enum. Son propuestas, no política humana aprobada. Factorización/justificación requieren observar forma/método; equivalencia sola no basta.

Cobertura y conteos se validarán en CB-03 sobre contratos reales. La clasificación A/B/F/E de este documento no sustituye el reporte por ítem que debe registrar `capability`, variantes aceptadas/rechazadas y razones de revisión.
