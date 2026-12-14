import type { MathNumericAcceptance, MathProcedureAuditDto, MathStepAuditDto, MathVerificationSpec } from '@plataforma/contracts';
export type { MathVerificationSpec } from '@plataforma/contracts';

/**
 * Operadores y precedencias para evaluación segura mediante Shunting-Yard.
 */
interface OperatorDef {
  prec: number;
  assoc: 'left' | 'right';
  unary?: boolean;
}

const OPERATORS: Record<string, OperatorDef> = {
  '+': { prec: 1, assoc: 'left' },
  '-': { prec: 1, assoc: 'left' },
  '*': { prec: 2, assoc: 'left' },
  '/': { prec: 2, assoc: 'left' },
  '^': { prec: 3, assoc: 'right' },
  '**': { prec: 3, assoc: 'right' },
  'u-': { prec: 3, assoc: 'right', unary: true },
  'u+': { prec: 3, assoc: 'right', unary: true }
};

const ALLOWED_MATH_FUNCTIONS: Record<string, (x: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  ln: Math.log,
  sqrt: Math.sqrt,
  abs: Math.abs
};

/**
 * Evaluador de expresiones determinista y seguro (SafeExpressionEvaluator).
 * Reemplaza completamente eval() y new Function() por un parser Shunting-Yard y RPN.
 */
export class SafeExpressionEvaluator {
  /**
   * Tokeniza una expresión matemática normalizada en tokens léxicos seguros.
   */
  static tokenize(expr: string): string[] {
    const clean = String(expr || '').trim();
    const tokens: string[] = [];
    const regex = /\s*([0-9]+(?:\.[0-9]+)?|\*\*|[a-zA-Z_][a-zA-Z0-9_.]*|[+\-*\/^(),])\s*/g;
    let match: RegExpExecArray | null;
    let consumed = 0;

    while ((match = regex.exec(clean)) !== null) {
      if (match.index !== consumed) return [];
      consumed = regex.lastIndex;
      if (match[1]) {
        tokens.push(match[1]);
      }
    }
    return consumed === clean.length ? tokens : [];
  }

  /**
   * Convierte tokens de notación infija a Notación Polaca Inversa (RPN) usando Shunting-Yard.
   */
  static toRPN(tokens: string[]): string[] | null {
    const outputQueue: string[] = [];
    const operatorStack: string[] = [];
    let prevToken: string | null = null;

    for (let i = 0; i < tokens.length; i++) {
      let token = tokens[i];

      // Eliminar prefijo Math. si está presente (ej: Math.sin -> sin, Math.PI -> PI)
      if (token.startsWith('Math.')) {
        token = token.slice(5);
      }

      // Constantes conocidas
      if (token === 'PI' || token === 'pi') {
        outputQueue.push(String(Math.PI));
        prevToken = token;
        continue;
      }
      if (token === 'E' || token === 'e') {
        outputQueue.push(String(Math.E));
        prevToken = token;
        continue;
      }

      // Números (enteros o decimales)
      if (/^[0-9]+(?:\.[0-9]+)?$/.test(token)) {
        outputQueue.push(token);
        prevToken = token;
        continue;
      }

      // Variable x
      if (token.toLowerCase() === 'x') {
        outputQueue.push('x');
        prevToken = token;
        continue;
      }

      // Funciones matemáticas autorizadas
      if (token in ALLOWED_MATH_FUNCTIONS) {
        operatorStack.push(`fn:${token}`);
        prevToken = token;
        continue;
      }

      // Manejo de operadores unarios (+ o - al inicio o después de otro operador o '(')
      if ((token === '+' || token === '-') && (prevToken === null || prevToken === '(' || prevToken in OPERATORS || prevToken === ',')) {
        token = token === '-' ? 'u-' : 'u+';
        // A prefix sign must not pop a pending power: 2^-2 is 2^(-2).
        operatorStack.push(token);
        prevToken = token;
        continue;
      }

      // Operadores aritméticos
      if (token in OPERATORS) {
        const o1 = OPERATORS[token];
        while (operatorStack.length > 0) {
          const top = operatorStack[operatorStack.length - 1];
          if (top.startsWith('fn:')) {
            outputQueue.push(operatorStack.pop()!);
            continue;
          }
          if (top in OPERATORS) {
            const o2 = OPERATORS[top];
            if ((o1.assoc === 'left' && o1.prec <= o2.prec) || (o1.assoc === 'right' && o1.prec < o2.prec)) {
              outputQueue.push(operatorStack.pop()!);
              continue;
            }
          }
          break;
        }
        operatorStack.push(token);
        prevToken = token;
        continue;
      }

      if (token === '(') {
        operatorStack.push('(');
        prevToken = token;
        continue;
      }

      if (token === ')') {
        let foundOpen = false;
        while (operatorStack.length > 0) {
          const top = operatorStack.pop()!;
          if (top === '(') {
            foundOpen = true;
            break;
          }
          outputQueue.push(top);
        }
        if (!foundOpen) return null; // Paréntesis desbalanceados
        if (operatorStack.length > 0 && operatorStack[operatorStack.length - 1].startsWith('fn:')) {
          outputQueue.push(operatorStack.pop()!);
        }
        prevToken = token;
        continue;
      }

      if (token === ',') {
        while (operatorStack.length > 0 && operatorStack[operatorStack.length - 1] !== '(') {
          outputQueue.push(operatorStack.pop()!);
        }
        prevToken = token;
        continue;
      }

      // Token no reconocido o no seguro
      return null;
    }

    while (operatorStack.length > 0) {
      const top = operatorStack.pop()!;
      if (top === '(' || top === ')') return null; // Paréntesis desbalanceados
      outputQueue.push(top);
    }

    return outputQueue;
  }

  /**
   * Evalúa la expresión RPN con una variable x opcional.
   */
  static evaluateRPN(rpn: string[], xVal: number = 0): number | null {
    const stack: number[] = [];

    for (const token of rpn) {
      if (token === 'x') {
        stack.push(xVal);
        continue;
      }

      if (/^-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?$/i.test(token)) {
        stack.push(Number(token));
        continue;
      }

      if (token === 'u-') {
        if (stack.length < 1) return null;
        stack.push(-stack.pop()!);
        continue;
      }
      if (token === 'u+') {
        if (stack.length < 1) return null;
        // Unary plus does not change value
        continue;
      }

      if (token.startsWith('fn:')) {
        const fnName = token.slice(3);
        const fn = ALLOWED_MATH_FUNCTIONS[fnName];
        if (!fn || stack.length < 1) return null;
        const arg = stack.pop()!;
        const res = fn(arg);
        if (!Number.isFinite(res) || Number.isNaN(res)) return null;
        stack.push(res);
        continue;
      }

      // Operadores binarios
      if (token in OPERATORS) {
        if (stack.length < 2) return null;
        const b = stack.pop()!;
        const a = stack.pop()!;
        let res: number;
        switch (token) {
          case '+': res = a + b; break;
          case '-': res = a - b; break;
          case '*': res = a * b; break;
          case '/':
            if (Math.abs(b) < 1e-12) return null; // División por cero
            res = a / b;
            break;
          case '^':
          case '**':
            res = Math.pow(a, b);
            break;
          default:
            return null;
        }
        if (!Number.isFinite(res) || Number.isNaN(res)) return null;
        stack.push(res);
        continue;
      }

      return null;
    }

    if (stack.length !== 1) return null;
    return stack[0];
  }

  /**
   * Evalúa una expresión directamente de forma segura.
   */
  static evaluate(expr: string, xVal: number = 0): number | null {
    const tokens = this.tokenize(expr);
    if (!tokens.length) return null;
    const rpn = this.toRPN(tokens);
    if (!rpn) return null;
    return this.evaluateRPN(rpn, xVal);
  }
}

export interface MathVerificationResult {
  status: 'VERIFIED' | 'INCONSISTENT' | 'UNVERIFIABLE';
  reasons: string[];
  expressions: string[];
  method: 'EXACT_RATIONAL' | 'NUMERIC' | 'NONE';
}

/** Computational facts emitted by the deterministic engine. The caller owns
 * correlation, persistence and privacy; the domain never performs I/O. */
export interface MathVerificationTraceEvent {
  stage:string;
  event:string;
  data?:Record<string,unknown>;
}
export interface MathVerificationTraceCollector {
  record(event:MathVerificationTraceEvent):void;
}

// Exact, bounded rational-polynomial arithmetic. Unsupported syntax is never
// accepted merely because it agrees at a finite collection of sample points.
type Fraction = { n: bigint; d: bigint };
type Polynomial = Fraction[];
type RationalFunction = { n: Polynomial; d: Polynomial; exclusions: string[] };
const ZERO: Fraction = { n: 0n, d: 1n };
const ONE: Fraction = { n: 1n, d: 1n };
const MAX_DEGREE = 32;

function traceFraction(value:Fraction):string { return `${value.n}/${value.d}`; }
function tracePolynomial(value:Polynomial):string[] { return value.map(traceFraction); }
function traceRational(value:RationalFunction|null):Record<string,unknown>|null {
  return value?{numerator:tracePolynomial(value.n),denominator:tracePolynomial(value.d),domainExclusions:[...value.exclusions]}:null;
}

function expandScientificNotation(expression:string):string {
  return expression.replace(/(^|[^A-Za-z0-9_.])(\d+(?:\.\d+)?)[eE]([+-]?\d+)(?![A-Za-z0-9_.])/g,(_match,prefix:string,mantissa:string,exponentText:string)=>{
    const exponent=Number(exponentText);
    if(!Number.isSafeInteger(exponent)||Math.abs(exponent)>1000)return `${prefix}SCIENTIFIC_NOTATION_OUT_OF_RANGE`;
    const point=mantissa.indexOf('.')<0?mantissa.length:mantissa.indexOf('.');
    const digits=mantissa.replace('.','');
    const target=point+exponent;
    if(target<=0)return `${prefix}0.${'0'.repeat(-target)}${digits}`;
    if(target>=digits.length)return `${prefix}${digits}${'0'.repeat(target-digits.length)}`;
    return `${prefix}${digits.slice(0,target)}.${digits.slice(target)}`;
  });
}

function integerSquareRoot(value:bigint):bigint {
  if(value<0n)throw new Error('NEGATIVE_SQUARE_ROOT');
  if(value<2n)return value;
  let x=value,y=(x+1n)>>1n;
  while(y<x){x=y;y=(x+value/x)>>1n;}
  return x;
}

function fraction(n: bigint, d: bigint = 1n): Fraction {
  if (d === 0n) throw new Error('ZERO_DENOMINATOR');
  if (n.toString(2).length > 4096 || d.toString(2).length > 4096) throw new Error('LIMIT');
  if (d < 0n) { n = -n; d = -d; }
  let a = n < 0n ? -n : n;
  let b = d;
  while (b !== 0n) { const r = a % b; a = b; b = r; }
  return { n: n / a, d: d / a };
}
function fadd(a: Fraction, b: Fraction): Fraction { return fraction(a.n * b.d + b.n * a.d, a.d * b.d); }
function fmul(a: Fraction, b: Fraction): Fraction { return fraction(a.n * b.n, a.d * b.d); }
function fneg(a: Fraction): Fraction { return { n: -a.n, d: a.d }; }
function trim(p: Polynomial): Polynomial {
  while (p.length > 1 && p[p.length - 1].n === 0n) p.pop();
  if (p.length > MAX_DEGREE + 1) throw new Error('DEGREE_LIMIT');
  return p;
}
function padd(a: Polynomial, b: Polynomial): Polynomial {
  return trim(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => fadd(a[i] || ZERO, b[i] || ZERO)));
}
function pneg(a: Polynomial): Polynomial { return a.map(fneg); }
function pmul(a: Polynomial, b: Polynomial): Polynomial {
  if (a.length + b.length - 2 > MAX_DEGREE) throw new Error('DEGREE_LIMIT');
  const out = Array.from({ length: a.length + b.length - 1 }, () => ZERO);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) out[i + j] = fadd(out[i + j], fmul(a[i], b[j]));
  return trim(out);
}
function pzero(p: Polynomial): boolean { return p.every(v => v.n === 0n); }
function pderivative(p: Polynomial): Polynomial {
  return p.length === 1 ? [ZERO] : p.slice(1).map((v, i) => fmul(v, fraction(BigInt(i + 1))));
}
function polynomialKey(p: Polynomial): string {
  const lead = p[p.length - 1];
  return p.map(v => fraction(v.n * lead.d, v.d * lead.n)).map(v => `${v.n}/${v.d}`).join(',');
}
function pdivmod(numerator:Polynomial,denominator:Polynomial):{quotient:Polynomial;remainder:Polynomial} {
  if(pzero(denominator))throw new Error('ZERO_POLYNOMIAL_DIVISOR');
  const remainder=trim([...numerator]);
  const quotient=Array.from({length:Math.max(1,remainder.length-denominator.length+1)},()=>ZERO);
  let steps=0;
  while(!pzero(remainder)&&remainder.length>=denominator.length) {
    if(++steps>MAX_DEGREE+1)throw new Error('POLYNOMIAL_DIVISION_LIMIT');
    const offset=remainder.length-denominator.length;
    const leadNumerator=remainder.at(-1)!;
    const leadDenominator=denominator.at(-1)!;
    const factor=fraction(leadNumerator.n*leadDenominator.d,leadNumerator.d*leadDenominator.n);
    quotient[offset]=fadd(quotient[offset],factor);
    for(let index=0;index<denominator.length;index++)
      remainder[offset+index]=fadd(remainder[offset+index]||ZERO,fneg(fmul(factor,denominator[index])));
    trim(remainder);
  }
  return {quotient:trim(quotient),remainder:trim(remainder)};
}
function monicPolynomial(value:Polynomial):Polynomial {
  if(pzero(value))return [ZERO];
  const lead=value.at(-1)!;
  return trim(value.map(coefficient=>fraction(coefficient.n*lead.d,coefficient.d*lead.n)));
}
function polynomialGcd(leftInput:Polynomial,rightInput:Polynomial):Polynomial {
  let left=trim([...leftInput]),right=trim([...rightInput]);
  let steps=0;
  while(!pzero(right)) {
    if(++steps>MAX_DEGREE+1)throw new Error('POLYNOMIAL_GCD_LIMIT');
    const remainder=pdivmod(left,right).remainder;
    left=right;right=remainder;
  }
  if(pzero(left))throw new Error('ZERO_POLYNOMIAL_GCD');
  return monicPolynomial(left);
}
function squareFreePolynomial(value:Polynomial):Polynomial {
  const polynomial=trim([...value]);
  if(pzero(polynomial)||polynomial.length<=1)return polynomial;
  const repeatedFactor=polynomialGcd(polynomial,pderivative(polynomial));
  const {quotient,remainder}=pdivmod(polynomial,repeatedFactor);
  if(!pzero(remainder))throw new Error('SQUARE_FREE_DIVISION_FAILED');
  return monicPolynomial(quotient);
}
function domainExclusionKey(exclusions:string[]):string {
  let combined:Polynomial=[ONE];
  const seen=new Set<string>();
  for(const key of exclusions) {
    if(seen.has(key))continue;
    seen.add(key);
    const polynomial=parseExclusionPolynomialKey(key);
    if(!polynomial)throw new Error('DOMAIN_EXCLUSION_UNSUPPORTED');
    const squareFree=squareFreePolynomial(polynomial);
    if(squareFree.length>1)combined=pmul(combined,squareFree);
  }
  if(combined.length<=1)return '';
  return polynomialKey(squareFreePolynomial(combined));
}
function exclude(p: Polynomial): string[] {
  if (pzero(p)) throw new Error('ZERO_DENOMINATOR');
  return p.length > 1 ? [polynomialKey(p)] : [];
}
function rfop(a: RationalFunction, b: RationalFunction, op: string): RationalFunction {
  const exclusions = [...a.exclusions, ...b.exclusions];
  if (op === '+') return { n: padd(pmul(a.n, b.d), pmul(b.n, a.d)), d: pmul(a.d, b.d), exclusions };
  if (op === '-') return rfop(a, { ...b, n: pneg(b.n) }, '+');
  if (op === '*') return { n: pmul(a.n, b.n), d: pmul(a.d, b.d), exclusions };
  if (op === '/') return { n: pmul(a.n, b.d), d: pmul(a.d, b.n), exclusions: [...exclusions, ...exclude(b.n)] };
  throw new Error('UNSUPPORTED_OPERATOR');
}
function exactExpression(normalized: string,onTrace?:(detail:{tokens?:string[];rpn?:string[];error?:string})=>void): RationalFunction | null {
  const fail=(error:string,tokens?:string[],rpn?:string[])=>{try{onTrace?.({tokens,rpn,error});}catch{} return null;};
  try {
    if (!normalized || normalized.length > 2000) return fail('EMPTY_OR_LENGTH_LIMIT');
    if (!/^[0-9x+\-*/().\s]+$/i.test(normalized)) return fail('UNSUPPORTED_SYMBOLS');
    const tokens = SafeExpressionEvaluator.tokenize(normalized);
    if (!tokens.length || tokens.length > 256) return fail('EMPTY_OR_TOKEN_LIMIT',tokens);
    const rpn = SafeExpressionEvaluator.toRPN(tokens);
    if (!rpn) return fail('RPN_REJECTED',tokens);
    const stack: RationalFunction[] = [];
    for (const token of rpn) {
      if (/^\d+(?:\.\d+)?$/.test(token)) {
        const decimals = token.split('.')[1]?.length || 0;
        stack.push({ n: [fraction(BigInt(token.replace('.', '')), 10n ** BigInt(decimals))], d: [ONE], exclusions: [] });
      } else if (token === 'x') stack.push({ n: [ZERO, ONE], d: [ONE], exclusions: [] });
      else if (token === 'u-' || token === 'u+') {
        const a = stack.pop(); if (!a) return fail('MISSING_UNARY_OPERAND',tokens,rpn);
        stack.push(token === 'u-' ? { ...a, n: pneg(a.n) } : a);
      } else if (['+', '-', '*', '/', '^', '**'].includes(token)) {
        const b = stack.pop(); const a = stack.pop(); if (!a || !b) return fail('MISSING_BINARY_OPERAND',tokens,rpn);
        if (token === '^' || token === '**') {
          if (b.n.length !== 1 || b.d.length !== 1 || b.exclusions.length) return fail('NON_INTEGER_POWER',tokens,rpn);
          const exponent = fraction(b.n[0].n * b.d[0].d, b.n[0].d * b.d[0].n);
          if (exponent.d !== 1n || exponent.n < -16n || exponent.n > 16n) return fail('POWER_LIMIT',tokens,rpn);
          let out: RationalFunction = { n: [ONE], d: [ONE], exclusions: a.exclusions };
          const base = exponent.n < 0n ? rfop(out, a, '/') : a;
          for (let i = 0; i < Math.abs(Number(exponent.n)); i++) out = rfop(out, base, '*');
          stack.push(out);
        } else stack.push(rfop(a, b, token));
      } else return fail('UNSUPPORTED_TOKEN',tokens,rpn);
    }
    if(stack.length!==1)return fail('STACK_ARITY',tokens,rpn);
    try{onTrace?.({tokens,rpn});}catch{}
    return stack[0];
  } catch(error) { return fail(error instanceof Error?error.message:'PARSE_EXCEPTION'); }
}

/** Replace only square roots whose rational argument has an exact rational root. */
function expandExactSquareRoots(expression:string):string {
  let output=expression;
  for(let pass=0;pass<16;pass++) {
    let changed=false;
    const next=output.replace(/\bsqrt\(\s*([^()]*)\s*\)/gi,(match,argument:string)=>{
      const parsed=exactExpression(argument.trim());
      if(!parsed||parsed.n.length!==1||parsed.d.length!==1||parsed.exclusions.length)return match;
      const value=fraction(parsed.n[0].n*parsed.d[0].d,parsed.n[0].d*parsed.d[0].n);
      if(value.n<0n)return match;
      const numerator=integerSquareRoot(value.n),denominator=integerSquareRoot(value.d);
      if(numerator*numerator!==value.n||denominator*denominator!==value.d)return match;
      changed=true;
      return denominator===1n?numerator.toString():`${numerator}/${denominator}`;
    });
    output=next;
    if(!changed)break;
  }
  return output;
}
function derivative(a: RationalFunction): RationalFunction {
  return {
    n: padd(pmul(pderivative(a.n), a.d), pneg(pmul(a.n, pderivative(a.d)))),
    d: pmul(a.d, a.d), exclusions: a.exclusions
  };
}
function exactComparison(a: RationalFunction | null, b: RationalFunction | null,onTrace?:(detail:Record<string,unknown>)=>void): MathVerificationResult['status'] {
  if (!a || !b) { try{onTrace?.({parsed:false});}catch{} return 'UNVERIFIABLE'; }
  try {
    const difference=padd(pmul(a.n, b.d), pneg(pmul(b.n, a.d)));
    const algebraicallyEqual=pzero(difference);
    const leftDomain=domainExclusionKey(a.exclusions),rightDomain=domainExclusionKey(b.exclusions),domainEqual=leftDomain===rightDomain;
    const status=!algebraicallyEqual?'INCONSISTENT':domainEqual?'VERIFIED':'UNVERIFIABLE';
    try{onTrace?.({parsed:true,crossProductDifference:tracePolynomial(difference),algebraicallyEqual,
      leftDomainExclusions:a.exclusions,rightDomainExclusions:b.exclusions,
      leftDomainCanonical:leftDomain,rightDomainCanonical:rightDomain,domainEqual,status});}catch{}
    return status;
  } catch(error) { try{onTrace?.({parsed:true,error:error instanceof Error?error.message:'COMPARISON_EXCEPTION'});}catch{} return 'UNVERIFIABLE'; }
}

function scalarFraction(value:RationalFunction|null):Fraction|null {
  if(!value||value.n.length!==1||value.d.length!==1||value.exclusions.length||value.d[0].n===0n)return null;
  return fraction(value.n[0].n*value.d[0].d,value.n[0].d*value.d[0].n);
}

function fractionFromNumber(value:number):Fraction|null {
  if(!Number.isFinite(value))return null;
  const expanded=expandScientificNotation(String(value));
  const match=expanded.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if(!match)return null;
  const decimals=match[3]||'';
  const numerator=BigInt(`${match[1]==='-'?'-':''}${match[2]}${decimals}`);
  return fraction(numerator,10n**BigInt(decimals.length));
}

function compareFractions(left:Fraction,right:Fraction):number {
  const a=left.n*right.d,b=right.n*left.d;
  return a<b?-1:a>b?1:0;
}

function absoluteFraction(value:Fraction):Fraction {
  return {n:value.n<0n?-value.n:value.n,d:value.d};
}

function compareAbsToPowerOfTen(value:Fraction,exponent:number):number {
  const numerator=value.n<0n?-value.n:value.n;
  const left=exponent>=0?numerator:value.n*10n**BigInt(-exponent);
  const right=exponent>=0?value.d*10n**BigInt(exponent):value.d;
  return left<right?-1:left>right?1:0;
}

function roundFraction(value:Fraction,decimalPlaces:number,mode:NonNullable<MathNumericAcceptance['roundingMode']>):Fraction {
  const scale=10n**BigInt(Math.abs(decimalPlaces));
  const numerator=decimalPlaces>=0?value.n*scale:value.n;
  const denominator=decimalPlaces>=0?value.d:value.d*scale;
  const sign=numerator<0n?-1n:1n,absolute=numerator<0n?-numerator:numerator;
  let quotient=absolute/denominator;
  const remainder=absolute%denominator;
  if(mode==='HALF_UP'&&remainder*2n>=denominator)quotient++;
  if(mode==='HALF_EVEN'&&(remainder*2n>denominator||(remainder*2n===denominator&&quotient%2n===1n)))quotient++;
  const rounded=sign*quotient;
  return decimalPlaces>=0?fraction(rounded,scale):fraction(rounded*scale);
}

function roundToSignificantDigits(value:Fraction,digits:number,mode:NonNullable<MathNumericAcceptance['roundingMode']>):Fraction {
  const absolute={n:value.n<0n?-value.n:value.n,d:value.d};
  if(absolute.n===0n)return ZERO;
  let exponent=absolute.n.toString().length-absolute.d.toString().length;
  if(compareAbsToPowerOfTen(absolute,exponent)<0)exponent--;
  while(compareAbsToPowerOfTen(absolute,exponent+1)>=0)exponent++;
  return roundFraction(value,digits-1-exponent,mode);
}

function roundByAcceptance(value:Fraction,acceptance:MathNumericAcceptance):Fraction|null {
  if(!acceptance.roundingMode)return null;
  if(acceptance.decimalPlaces!=null&&acceptance.significantDigits!=null)return null;
  if(acceptance.decimalPlaces!=null)return roundFraction(value,acceptance.decimalPlaces,acceptance.roundingMode);
  if(acceptance.significantDigits!=null)return roundToSignificantDigits(value,acceptance.significantDigits,acceptance.roundingMode);
  return null;
}

function roundingIsStable(value:number,errorBound:number,acceptance:MathNumericAcceptance):boolean {
  if(acceptance.decimalPlaces==null&&acceptance.significantDigits==null)return true;
  if(value<=errorBound)return false;
  const low=fractionFromNumber(value-errorBound),center=fractionFromNumber(value),high=fractionFromNumber(value+errorBound);
  if(!low||!center||!high)return false;
  const roundedLow=roundByAcceptance(low,acceptance),roundedCenter=roundByAcceptance(center,acceptance),roundedHigh=roundByAcceptance(high,acceptance);
  return !!roundedLow&&!!roundedCenter&&!!roundedHigh
    &&compareFractions(roundedLow,roundedCenter)===0&&compareFractions(roundedCenter,roundedHigh)===0;
}

function applyNumericAcceptance(expected:Fraction,student:Fraction,acceptance?:MathNumericAcceptance,uncertainty:Fraction=ZERO):MathVerificationResult['status']|null {
  if(!acceptance)return null;
  try {
    let expectedValue=expected,studentValue=student;
    if(acceptance.decimalPlaces!=null||acceptance.significantDigits!=null) {
      const roundedExpected=roundByAcceptance(expected,acceptance),roundedStudent=roundByAcceptance(student,acceptance);
      if(!roundedExpected||!roundedStudent)return null;
      expectedValue=roundedExpected;studentValue=roundedStudent;
      if(compareFractions(expectedValue,studentValue)===0)return 'VERIFIED';
    }
    const absoluteTolerance=fractionFromNumber(acceptance.absoluteTolerance??0);
    const relativeTolerance=fractionFromNumber(acceptance.relativeTolerance??0);
    if(!absoluteTolerance||!relativeTolerance)return null;
    if(absoluteTolerance.n===0n&&relativeTolerance.n===0n)return uncertainty.n===0n?'INCONSISTENT':'UNVERIFIABLE';
    const numerator=studentValue.n*expectedValue.d-expectedValue.n*studentValue.d;
    const difference=fraction(numerator<0n?-numerator:numerator,studentValue.d*expectedValue.d);
    const relativeLimit=fmul(relativeTolerance,absoluteFraction(expectedValue));
    const allowed=compareFractions(absoluteTolerance,relativeLimit)>=0?absoluteTolerance:relativeLimit;
    const upperDifference=fadd(difference,uncertainty);
    const lowerNumerator=difference.n*uncertainty.d-uncertainty.n*difference.d;
    const lowerDifference=lowerNumerator<=0n?ZERO:fraction(lowerNumerator,difference.d*uncertainty.d);
    if(compareFractions(upperDifference,allowed)<=0)return 'VERIFIED';
    if(compareFractions(lowerDifference,allowed)>0)return 'INCONSISTENT';
    return uncertainty.n===0n?'INCONSISTENT':'UNVERIFIABLE';
  } catch {
    return null;
  }
}

function evaluateApproximateNumeric(expression:string):{value:number;errorBound:number}|null {
  const normalized=expandExactSquareRoots(MathEvaluatorEngine.normalizeExpression(expression));
  const match=normalized.match(/^sqrt\(\s*(.+)\s*\)$/i);
  if(!match)return null;
  const radicand=scalarFraction(exactExpression(expandScientificNotation(match[1])));
  if(!radicand||radicand.n<0n)return null;
  const radicandNumber=Number(radicand.n)/Number(radicand.d);
  if(!Number.isFinite(radicandNumber)||(radicandNumber===0&&radicand.n!==0n))return null;
  const value=Math.sqrt(radicandNumber);
  if(!Number.isFinite(value)||value===0)return null;
  // This conservative numeric uncertainty is never added to the teacher's
  // allowance; it only prevents a floating square-root approximation from
  // deciding a boundary it cannot distinguish safely.
  const errorBound=Math.max(Number.MIN_VALUE*8,Math.abs(value)*Number.EPSILON*8);
  return {value,errorBound};
}

function fractionEqual(left:Fraction,right:Fraction):boolean { return compareFractions(left,right)===0; }
function fractionKey(value:Fraction):string { const normalized=fraction(value.n,value.d);return `${normalized.n}/${normalized.d}`; }
function parseScalarExpression(value:string):Fraction|null {
  const parsed=exactExpression(expandExactSquareRoots(MathEvaluatorEngine.normalizeExpression(value)));
  return scalarFraction(parsed);
}

type EquationSolution = {kind:'EMPTY'}|{kind:'SINGLE';value:Fraction}|{kind:'ALL';excluded:Fraction[]};
type ParsedEquation = {left:string;right:string;display:string};

function splitEquationAtEquality(value:string):[string,string]|null {
  let depth=0,index=-1;
  for(let i=0;i<value.length;i++){
    if(value[i]==='(')depth++;
    else if(value[i]===')'){depth--;if(depth<0)return null;}
    else if(value[i]==='='&&depth===0){if(index>=0||value[i-1]==='='||value[i+1]==='=')return null;index=i;}
  }
  if(depth!==0||index<0)return null;
  const left=value.slice(0,index).trim(),right=value.slice(index+1).trim();
  return left&&right?[left,right]:null;
}

function parseEquationChain(text:string,variable:string):ParsedEquation[]|null {
  if(!text||text.length>8000)return null;
  const variablePattern=new RegExp(`\\b${variable}\\b`,'gi');
  const rows:ParsedEquation[]=[];
  const lines=text.replace(/\\(?:Rightarrow|to)\b/g,'→').split(/\r?\n/).filter(line=>line.trim());
  for(let line of lines){
    line=line.trim().replace(/\.$/,'').replace(/^(?:\d+[.)]|[-*•])\s*/,'').replace(/^paso\s+\d+\s*:\s*/i,'');
    const chain=line.split(/(?:→|⇒|⟹|⟶)/).map(part=>part.trim()).filter(Boolean);
    if(!chain.length)return null;
    for(const item of chain){
      const equality=splitEquationAtEquality(item);if(!equality)return null;
      const normalized=[equality[0],equality[1]].map(side=>MathEvaluatorEngine.normalizeExpression(side).replace(variablePattern,'x'));
      if(normalized.some(side=>!side||side==='INVALID_NUMERIC_WHITESPACE'||!exactExpression(side)))return null;
      rows.push({left:normalized[0],right:normalized[1],display:`${normalized[0]}=${normalized[1]}`});
      if(rows.length>64)return null;
    }
  }
  return rows.length?rows:null;
}

function parseExclusionPolynomialKey(key:string):Fraction[]|null {
  const values=key.split(',').map(value=>{
    const match=/^(-?\d+)\/(\d+)$/.exec(value);
    return match?fraction(BigInt(match[1]),BigInt(match[2])):null;
  });
  return values.length&&values.every((value):value is Fraction=>value!==null)?values:null;
}

function rootsFromExclusionKey(key:string):Fraction[]|null {
  const coefficients=parseExclusionPolynomialKey(key);if(!coefficients)return null;
  while(coefficients.length>1&&coefficients.at(-1)!.n===0n)coefficients.pop();
  if(coefficients.length===1)return coefficients[0].n===0n?null:[];
  if(coefficients.length!==2||coefficients[1].n===0n)return null;
  const root=fraction(-coefficients[0].n*coefficients[1].d,coefficients[0].d*coefficients[1].n);
  return [root];
}

function uniqueFractions(values:Fraction[]):Fraction[] {
  const byKey=new Map<string,Fraction>();for(const value of values)byKey.set(fractionKey(value),value);
  return [...byKey.values()].sort(compareFractions);
}

function solveLinearEquation(equation:ParsedEquation,configuredExclusions:string[]):EquationSolution|null {
  const left=exactExpression(equation.left),right=exactExpression(equation.right);
  if(!left||!right)return null;
  const difference=rfop(left,right,'-');
  if(difference.n.length>2)return null;
  const exclusions:Fraction[]=[];
  for(const key of difference.exclusions){const roots=rootsFromExclusionKey(key);if(!roots)return null;exclusions.push(...roots);}
  for(const raw of configuredExclusions){const value=parseScalarExpression(raw);if(!value)return null;exclusions.push(value);}
  const restricted=uniqueFractions(exclusions);
  const constant=difference.n[0]||ZERO,coefficient=difference.n[1]||ZERO;
  if(coefficient.n===0n)return constant.n===0n?{kind:'ALL',excluded:restricted}:{kind:'EMPTY'};
  const root=fraction(-constant.n*coefficient.d,constant.d*coefficient.n);
  if(restricted.some(value=>fractionEqual(value,root)))return {kind:'EMPTY'};
  return {kind:'SINGLE',value:root};
}

function sameEquationSolution(left:EquationSolution,right:EquationSolution):boolean {
  if(left.kind!==right.kind)return false;
  if(left.kind==='EMPTY')return true;
  if(left.kind==='SINGLE'&&right.kind==='SINGLE')return fractionEqual(left.value,right.value);
  if(left.kind==='ALL'&&right.kind==='ALL')return left.excluded.length===right.excluded.length
    &&left.excluded.every((value,index)=>fractionEqual(value,right.excluded[index]));
  return false;
}

type UnitDefinition = {dimension:string;factor:Fraction};
const UNIT_CATALOG:Record<string,UnitDefinition>={
  mm:{dimension:'L',factor:fraction(1n,1000n)},cm:{dimension:'L',factor:fraction(1n,100n)},m:{dimension:'L',factor:ONE},km:{dimension:'L',factor:fraction(1000n)},
  mg:{dimension:'M',factor:fraction(1n,1000n)},g:{dimension:'M',factor:ONE},kg:{dimension:'M',factor:fraction(1000n)},
  ms:{dimension:'T',factor:fraction(1n,1000n)},s:{dimension:'T',factor:ONE},min:{dimension:'T',factor:fraction(60n)},h:{dimension:'T',factor:fraction(3600n)},
  'm/s':{dimension:'L T-1',factor:ONE},'km/h':{dimension:'L T-1',factor:fraction(5n,18n)},'m/s^2':{dimension:'L T-2',factor:ONE}
};

function parseQuantity(value:string):{magnitude:Fraction;unit:string;definition:UnitDefinition}|{error:'UNIT_REQUIRED'|'UNIT_UNSUPPORTED'|'SEPARATOR_REQUIRED'|'VALUE_INVALID'} {
  const normalized=value.trim().replace(/m\/s²/g,'m/s^2');
  const match=/^(.+?)\s+([A-Za-z]+(?:\/[A-Za-z]+(?:\^2)?)?)$/.exec(normalized);
  if(!match){
    if(/^[-+]?\d/.test(normalized)&&/[A-Za-z]/.test(normalized))return {error:'SEPARATOR_REQUIRED'};
    return {error:'UNIT_REQUIRED'};
  }
  const unit=match[2],definition=UNIT_CATALOG[unit],magnitude=parseScalarExpression(match[1]);
  if(!definition)return {error:'UNIT_UNSUPPORTED'};
  return magnitude?{magnitude,unit,definition}:{error:'VALUE_INVALID'};
}

function extractQuantityStatements(text:string):string[] {
  if(!text||text.length>8000)return [];
  const statements:string[]=[];
  for(let line of text.split(/\r?\n/).filter(value=>value.trim())){
    // A list marker must be followed by whitespace. Without it, "2.01 m"
    // was mistaken for item 2 and silently reduced to "01 m".
    line=line.trim().replace(/^(?:\d+[.)]\s+|[-*•]\s+)/,'');
    const marker=line.match(/^(?:el\s+resultado\s+es|la\s+respuesta\s+es|resultado\s*:|respuesta\s*:|por\s+lo\s+tanto\s*,?)\s*/i);
    if(marker)line=line.slice(marker[0].length).trim();
    const chain=line.split(/(?:→|⇒|⟹|⟶|=)/).map(value=>value.trim()).filter(Boolean);
    if(chain.length)statements.push(...chain);
  }
  return statements.length<=64?statements:[];
}

/** Split only top-level additive terms; signs in powers, products and groups are not separators. */
function splitTopLevelAdditiveTerms(expression: string): string[] | null {
  const terms: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth < 0) return null;
    } else if (depth === 0 && (char === '+' || char === '-') && i > start
      && !'+-*/^'.includes(expression[i - 1])) {
      terms.push(expression.slice(start, i));
      start = i;
    }
  }
  if (depth !== 0) return null;
  terms.push(expression.slice(start));
  return terms.filter(term => term.trim().length > 0);
}

function unwrapOuterParentheses(value: string): string {
  let result = value;
  while (result.startsWith('(') && result.endsWith(')')) {
    let depth = 0;
    let enclosesAll = true;
    for (let i = 0; i < result.length; i++) {
      if (result[i] === '(') depth++;
      else if (result[i] === ')') depth--;
      if (depth === 0 && i < result.length - 1) { enclosesAll = false; break; }
    }
    if (!enclosesAll) break;
    result = result.slice(1, -1).trim();
  }
  return result;
}

/** Returns the exact scalar coefficient for an additive, x-independent C term. */
function integrationConstantCoefficient(term: string): Fraction | null {
  const compact = term.replace(/\s+/g, '');
  const sign = compact.startsWith('-') ? -1n : 1n;
  const unsigned = compact.replace(/^[+-]/, '');
  const unwrapped = unwrapOuterParentheses(unsigned);
  const match = unwrapped.match(/^(?:(\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\*)?(?:c|constante)$/i);
  if (!match) return null;
  const parsed = exactExpression(match[1] || '1');
  if (!parsed || parsed.n.length !== 1 || parsed.d.length !== 1 || parsed.exclusions.length) return null;
  const numerator = parsed.n[0];
  const denominator = parsed.d[0];
  if (denominator.n === 0n) return null;
  return fraction(sign * numerator.n * denominator.d, numerator.d * denominator.n);
}

function hasStandaloneConstantSymbol(expression: string): boolean {
  return /\b(?:c|constante)\b/i.test(expression);
}

/**
 * Verificador matemático acotado. verifyResponse prueba identidades racionales
 * exactamente; expresiones fuera del dominio admitido requieren revisión.
 * Los helpers numéricos no constituyen un CAS ni una demostración universal.
 */
function hasAmbiguousScalarCollection(value:unknown):boolean {
  const normalized=String(value||'')
    .replace(/\\left\s*\(/g,'(').replace(/\\right\s*\)/g,')')
    .replace(/\\left\s*\[/g,'[').replace(/\\right\s*\]/g,']');
  return /\(\s*[^(),]*,\s*[^(),]*\)|\[\s*[^\[\],]*,\s*[^\[\],]*\]/u.test(normalized);
}

export class MathEvaluatorEngine {
  private static readonly EPSILON = 1e-5;

  /** Compatibility for explicit mathematical answer references; never infer
   * answers from regexes, questions, explanations or student text. */
  static inferVerificationSpec(expectedSolution?: string): MathVerificationSpec | undefined {
    const reference = String(expectedSolution || '').trim();
    const characters = reference.replace(/\b(?:sin|cos|tan|ln|log|exp|sqrt|abs)\b/g, '');
    if (!reference || !/^[0-9xXcC+\-*/^().,%\s\\{}]+$/.test(characters)) return undefined;
    return {
      kind: this.hasConstantOfIntegration(reference) ? 'INTEGRAL'
        : this.evaluateNumeric(reference) !== null ? 'NUMERIC' : 'EXPRESSION',
      expectedExpression: reference
    };
  }

  /** Only explicitly delimited mathematical claims are extracted from prose.
   * Other prose remains unverified; the LLM cannot choose or rewrite expressions.
   */
  static extractResponseExpressions(text: string): string[] {
    if (!text || text.length > 8000) return [];
    const expressions: string[] = [];
    for (const raw of text.split(/\r?\n/).filter(line => line.trim())) {
      let line = raw.trim();
      const markers = [...line.matchAll(/(?:el\s+resultado\s+es|la\s+respuesta\s+es|resultado\s*:|respuesta\s*:|dando|por\s+lo\s+tanto\s*,?)\s*/gi)];
      if (markers.length) {
        // Preserve explicit arithmetic equalities before a result label. Previously,
        // taking the text after the last label discarded contradictory work such as
        // "2+2=5; resultado: 4" and allowed the final answer to mask it.
        const prefix = line.slice(0, markers[0].index!).trim();
        const equalities = [...prefix.matchAll(/(?<![\p{L}\p{N}_.])([0-9().+*/^\s-]+=[0-9().+*/^\s-]+)(?![\p{L}\p{N}_.])/gu)];
        for (const equality of equalities) {
          const parts = equality[1].split('=').map(value => value.trim());
          if (parts.length < 2 || parts.some(value => !exactExpression(this.normalizeExpression(value)))) return [];
          expressions.push(...parts);
        }
        const last = markers[markers.length - 1];
        line = line.slice(last.index! + last[0].length);
      }
      line = line.replace(/\.$/, '').trim();
      // Labels are not claims of equivalence (f(x)=..., x=..., f'(x)=...).
      line = line.replace(/^[a-zA-Z](?:'|\([xX]\)|'\([xX]\))?\s*=\s*/, '');
      if (!line || /==/.test(line)) return [];
      const parts = line.split('=').map(v => v.trim());
      if (parts.some(v => !v)) return [];
      expressions.push(...parts);
    }
    return expressions;
  }

  /** Deterministic verification used for grading and tutor progress.
   * Supported proof domain: rational expressions in x, degree <= 32, bounded
   * integer powers. Transcendental identities/domains require teacher review.
   */
  static verifyResponse(studentResponse: string, spec: MathVerificationSpec, trace?:MathVerificationTraceCollector): MathVerificationResult {
    const expressions = this.extractResponseExpressions(studentResponse);
    const record=(stage:string,event:string,data?:Record<string,unknown>)=>{try{trace?.record({stage,event,...(data?{data}:{})});}catch{/* tracing must never change the academic result */}};
    const result = (status: MathVerificationResult['status'], reason: string, method: MathVerificationResult['method'] = 'EXACT_RATIONAL', reportedExpressions=expressions): MathVerificationResult => {
      const value={status,reasons:reason?[reason]:[],expressions:reportedExpressions,method};
      record('decision','TERMINAL',{status:value.status,reasons:[...value.reasons],method:value.method,expressionCount:value.expressions.length});
      return value;
    };
    record('input','RECEIVED',{kind:spec?.kind||null,responseLength:String(studentResponse??'').length});
    record('response','EXPRESSIONS_EXTRACTED',{count:expressions.length,expressions});
    const finish=(value:MathVerificationResult):MathVerificationResult=>value;
    const compare=(left:RationalFunction|null,right:RationalFunction|null,purpose:string):MathVerificationResult['status']=>
      exactComparison(left,right,detail=>record('comparison','EXACT_RATIONAL',{purpose,left:traceRational(left),right:traceRational(right),...detail}));
    if (!spec || !['NUMERIC', 'EXPRESSION', 'DERIVATIVE', 'INTEGRAL','EQUATION','QUANTITY'].includes(spec.kind) || !spec.expectedExpression?.trim()) {
      return finish(result('UNVERIFIABLE', 'MATH_REFERENCE_MISSING', 'NONE'));
    }
    if(spec.kind==='EXPRESSION'&&hasAmbiguousScalarCollection(spec.expectedExpression)) {
      record('reference','SCALAR_COLLECTION_REFERENCE_REJECTED',{reason:'MATH_SCALAR_REFERENCE_AMBIGUOUS_COLLECTION'});
      return finish(result('UNVERIFIABLE','MATH_SCALAR_REFERENCE_AMBIGUOUS_COLLECTION','NONE'));
    }
    if(spec.kind==='EXPRESSION'&&expressions.some(hasAmbiguousScalarCollection)) {
      record('response','SCALAR_COLLECTION_RESPONSE_REJECTED',{reason:'MATH_SCALAR_RESPONSE_AMBIGUOUS_COLLECTION'});
      return finish(result('UNVERIFIABLE','MATH_SCALAR_RESPONSE_AMBIGUOUS_COLLECTION','NONE'));
    }
    if(spec.kind==='QUANTITY') {
      const expectedMagnitude=parseScalarExpression(spec.expectedExpression),expectedDefinition=spec.unit?UNIT_CATALOG[spec.unit]:undefined;
      record('reference','QUANTITY_REFERENCE',{parsed:Boolean(expectedMagnitude),unit:spec.unit||null,dimension:expectedDefinition?.dimension||null,
        baseMagnitude:expectedMagnitude&&expectedDefinition?traceFraction(fmul(expectedMagnitude,expectedDefinition.factor)):null});
      if(!expectedMagnitude||!expectedDefinition)return finish(result('UNVERIFIABLE','MATH_QUANTITY_REFERENCE_INVALID','NONE'));
      const expectedBase=fmul(expectedMagnitude,expectedDefinition.factor),claims=extractQuantityStatements(studentResponse);
      record('response','QUANTITY_CLAIMS',{claims});
      if(!claims.length)return finish(result('UNVERIFIABLE','MATH_RESPONSE_NOT_PARSEABLE','NONE',[]));
      const values:Fraction[]=[];
      for(const claim of claims){
        const parsed=parseQuantity(claim);
        if('error' in parsed){
          const reason=parsed.error==='UNIT_REQUIRED'?'MATH_QUANTITY_UNIT_REQUIRED'
            :parsed.error==='UNIT_UNSUPPORTED'?'MATH_QUANTITY_UNIT_UNSUPPORTED'
              :parsed.error==='SEPARATOR_REQUIRED'?'MATH_QUANTITY_SEPARATOR_REQUIRED':'MATH_QUANTITY_VALUE_INVALID';
          record('parse','QUANTITY_PARSE_FAILED',{claim,error:parsed.error});
          return finish(result('UNVERIFIABLE',reason,'NONE',claims));
        }
        const baseValue=fmul(parsed.magnitude,parsed.definition.factor);
        record('parse','QUANTITY_PARSED',{claim,unit:parsed.unit,dimension:parsed.definition.dimension,magnitude:traceFraction(parsed.magnitude),baseMagnitude:traceFraction(baseValue)});
        if(parsed.definition.dimension!==expectedDefinition.dimension)return finish(result('INCONSISTENT','MATH_QUANTITY_DIMENSION_MISMATCH','EXACT_RATIONAL',claims));
        values.push(baseValue);
      }
      if(values.some((value,index)=>index>0&&!fractionEqual(value,values[index-1])))return finish(result('INCONSISTENT','MATH_QUANTITY_STEP_INCONSISTENT','EXACT_RATIONAL',claims));
      const status=fractionEqual(values.at(-1)!,expectedBase)?'VERIFIED':'INCONSISTENT';
      record('comparison','QUANTITY_FINAL',{student:traceFraction(values.at(-1)!),expected:traceFraction(expectedBase),status});
      return finish(result(status,status==='VERIFIED'?'':'MATH_QUANTITY_INCONSISTENT','EXACT_RATIONAL',claims));
    }
    if(spec.kind==='EQUATION') {
      const variable=spec.variable||'x';
      if(!/^[a-df-z]$/i.test(variable))return finish(result('UNVERIFIABLE','MATH_EQUATION_REFERENCE_INVALID','NONE'));
      const expectedRows=parseEquationChain(spec.expectedExpression,variable);
      if(!expectedRows)return finish(result('UNVERIFIABLE','MATH_EQUATION_REFERENCE_INVALID','NONE'));
      const configuredExclusions=spec.excludedValues||[];
      const expectedSolutions=expectedRows.map(row=>solveLinearEquation(row,configuredExclusions));
      if(expectedSolutions.some(solution=>!solution))return finish(result('UNVERIFIABLE','MATH_EQUATION_OUTSIDE_SUPPORTED_DOMAIN','NONE',expectedRows.map(row=>row.display)));
      if(expectedSolutions.some((solution,index)=>index>0&&!sameEquationSolution(solution!,expectedSolutions[0]!)))
        return finish(result('UNVERIFIABLE','MATH_EQUATION_REFERENCE_INVALID','NONE',expectedRows.map(row=>row.display)));
      const rows=parseEquationChain(studentResponse,variable);
      if(!rows)return finish(result('UNVERIFIABLE','MATH_RESPONSE_NOT_PARSEABLE','NONE',[]));
      const solutions=rows.map(row=>solveLinearEquation(row,configuredExclusions));
      if(solutions.some(solution=>!solution))return finish(result('UNVERIFIABLE','MATH_EQUATION_OUTSIDE_SUPPORTED_DOMAIN','NONE',rows.map(row=>row.display)));
      const reference=expectedSolutions[0]!;
      const status=solutions.every(solution=>sameEquationSolution(solution!,reference))?'VERIFIED':'INCONSISTENT';
      record('comparison','EQUATION_SOLUTIONS',{variable,reference:expectedSolutions.map(solution=>solution?.kind==='SINGLE'?traceFraction(solution.value):solution?.kind==='ALL'?{kind:'ALL',excluded:solution.excluded.map(traceFraction)}:solution?.kind),
        student:solutions.map(solution=>solution?.kind==='SINGLE'?traceFraction(solution.value):solution?.kind==='ALL'?{kind:'ALL',excluded:solution.excluded.map(traceFraction)}:solution?.kind),status});
      return finish(result(status,status==='VERIFIED'?'':'MATH_EQUATION_SOLUTION_SET_INCONSISTENT','EXACT_RATIONAL',rows.map(row=>row.display)));
    }
    if (!expressions.length || expressions.length > 64) return finish(result('UNVERIFIABLE', 'MATH_RESPONSE_NOT_PARSEABLE', 'NONE'));
    const requireC = spec.kind === 'INTEGRAL'
      ? spec.requireIntegrationConstant ?? this.hasConstantOfIntegration(spec.expectedExpression)
      : false;
    // A teacher may store one concrete primitive while separately requiring
    // students to include the arbitrary constant. Only reject a malformed C
    // that appears in the reference and cancels/is not additive.
    if (spec.kind === 'INTEGRAL' && requireC && this.hasConstantOfIntegration(spec.expectedExpression)
      && !this.hasFreeIntegrationConstant(spec.expectedExpression)) {
      return finish(result('UNVERIFIABLE', 'MATH_INTEGRAL_REFERENCE_INVALID'));
    }
    if (spec.kind !== 'INTEGRAL' && this.hasConstantOfIntegration(spec.expectedExpression)) {
      return finish(result('UNVERIFIABLE', 'MATH_REFERENCE_CONSTANT_UNEXPECTED', 'NONE'));
    }
    const parse = (text: string,role:'student'|'reference'|'source',index?:number) => {
      const stripped=this.stripConstantOfIntegration(text).replace(/(\d+(?:\.\d+)?)%/g, '($1/100)');
      const normalized=this.normalizeExpression(stripped),expanded=expandExactSquareRoots(normalized);
      record('normalization','EXPRESSION_NORMALIZED',{role,index,original:text,afterConstantAndPercent:stripped,normalized,afterExactRoots:expanded});
      let tokens:string[]|undefined,rpn:string[]|undefined,parseError:string|undefined;
      const parsed=exactExpression(expanded,(detail)=>{tokens=detail.tokens;rpn=detail.rpn;parseError=detail.error;});
      record('parse','EXACT_RATIONAL_PARSE',{role,index,tokens,rpn,parseError:parseError||null,result:traceRational(parsed),parsed:Boolean(parsed)});
      return parsed;
    };
    const expected = parse(spec.expectedExpression,'reference');
    const parsed = expressions.map((expression,index)=>parse(expression,'student',index));
    if(spec.kind==='NUMERIC') {
      if(expected&&(expected.n.length>1||expected.d.length>1||expected.exclusions.length))
        return result('UNVERIFIABLE','MATH_NUMERIC_EXPECTED','NONE');
      const expectedScalar=scalarFraction(expected),studentScalars=parsed.map(scalarFraction);
      record('scoring','NUMERIC_ACCEPTANCE_CONFIG',{acceptance:spec.numericAcceptance||null,expected:expectedScalar?traceFraction(expectedScalar):null,
        student:studentScalars.map(value=>value?traceFraction(value):null)});
      if(expectedScalar&&studentScalars.every((value):value is Fraction=>value!==null)) {
        for(let i=1;i<parsed.length;i++) {
          const stepStatus=compare(parsed[i-1],parsed[i],`NUMERIC_STEP_${i}`);
          if(stepStatus!=='VERIFIED')return result(stepStatus,stepStatus==='INCONSISTENT'?'MATH_STEP_INCONSISTENT':'MATH_STEP_DOMAIN_UNVERIFIED');
        }
        const last=studentScalars[studentScalars.length-1];
        const exactStatus=compare(parsed[parsed.length-1],expected,'NUMERIC_FINAL');
        if(exactStatus==='VERIFIED')return result('VERIFIED','');
        const accepted=applyNumericAcceptance(expectedScalar,last,spec.numericAcceptance);
        record('comparison','NUMERIC_ACCEPTANCE',{expected:traceFraction(expectedScalar),student:traceFraction(last),acceptance:spec.numericAcceptance||null,
          exactStatus,accepted:accepted||null});
        if(accepted)return result(accepted,accepted==='VERIFIED'?'':'MATH_FINAL_INCONSISTENT',spec.numericAcceptance?'NUMERIC':'EXACT_RATIONAL');
        return result(exactStatus,exactStatus==='INCONSISTENT'?'MATH_FINAL_INCONSISTENT':'MATH_DOMAIN_UNVERIFIED');
      }
      const hasApproximateRoot=/\bsqrt\s*\(/i.test(spec.expectedExpression)||expressions.some(value=>/\bsqrt\s*\(/i.test(value));
      if(expressions.length===1&&spec.numericAcceptance&&hasApproximateRoot) {
        const expectedApprox=evaluateApproximateNumeric(spec.expectedExpression);
        const studentApprox=evaluateApproximateNumeric(expressions[0]);
        record('calculation','APPROXIMATE_NUMERIC_EVALUATION',{expected:expectedApprox?{value:expectedApprox.value,errorBound:expectedApprox.errorBound}:null,
          student:studentApprox?{value:studentApprox.value,errorBound:studentApprox.errorBound}:null,acceptance:spec.numericAcceptance});
        const expectedValue=expectedScalar||(expectedApprox==null?null:fractionFromNumber(expectedApprox.value));
        const studentValue=studentScalars[0]||(studentApprox==null?null:fractionFromNumber(studentApprox.value));
        if(expectedValue&&studentValue) {
          if(expectedApprox&&!roundingIsStable(expectedApprox.value,expectedApprox.errorBound,spec.numericAcceptance)
            ||studentApprox&&!roundingIsStable(studentApprox.value,studentApprox.errorBound,spec.numericAcceptance))
            return result('UNVERIFIABLE','MATH_NUMERIC_PRECISION_UNCERTAIN','NUMERIC');
          try {
            const hasPrecision=spec.numericAcceptance.decimalPlaces!=null||spec.numericAcceptance.significantDigits!=null;
            const uncertainty=hasPrecision?ZERO:fadd(
              expectedApprox?fractionFromNumber(expectedApprox.errorBound)!:ZERO,
              studentApprox?fractionFromNumber(studentApprox.errorBound)!:ZERO
            );
            const accepted=applyNumericAcceptance(expectedValue,studentValue,spec.numericAcceptance,uncertainty);
            record('comparison','APPROXIMATE_NUMERIC_ACCEPTANCE',{expected:traceFraction(expectedValue),student:traceFraction(studentValue),uncertainty:traceFraction(uncertainty),
              acceptance:spec.numericAcceptance,accepted:accepted||null});
            if(accepted)return result(accepted,accepted==='VERIFIED'?'':accepted==='INCONSISTENT'?'MATH_FINAL_INCONSISTENT':'MATH_NUMERIC_PRECISION_UNCERTAIN','NUMERIC');
          } catch { return result('UNVERIFIABLE','MATH_COMPLEXITY_LIMIT','NONE'); }
        }
      }
      return result('UNVERIFIABLE','MATH_OUTSIDE_SUPPORTED_DOMAIN','NONE');
    }
    if (!expected || parsed.some(v => !v)) return result('UNVERIFIABLE', 'MATH_OUTSIDE_SUPPORTED_DOMAIN', 'NONE');
    if (spec.kind !== 'INTEGRAL' && expressions.some(v => this.hasConstantOfIntegration(v))) {
      return result('UNVERIFIABLE', 'MATH_UNEXPECTED_INTEGRATION_CONSTANT');
    }
    try {
      // A malformed reference is not a student's mathematical error.
      if (spec.kind === 'DERIVATIVE') {
        const source = spec.sourceExpression ? parse(spec.sourceExpression,'source') : null;
        if (!source || compare(source?derivative(source):null, expected,'DERIVATIVE_REFERENCE') !== 'VERIFIED') {
          return result('UNVERIFIABLE', 'MATH_DERIVATIVE_REFERENCE_INVALID');
        }
      }
      if (spec.kind === 'INTEGRAL' && spec.sourceExpression) {
        const source = parse(spec.sourceExpression,'source');
        if (!source || compare(derivative(expected), source,'INTEGRAL_REFERENCE') !== 'VERIFIED') {
          return result('UNVERIFIABLE', 'MATH_INTEGRAL_REFERENCE_INVALID');
        }
      }
      for (let i = 1; i < parsed.length; i++) {
        const status = compare(parsed[i - 1], parsed[i],`STUDENT_STEP_${i}`);
        if (status !== 'VERIFIED') return result(status, status === 'INCONSISTENT' ? 'MATH_STEP_INCONSISTENT' : 'MATH_STEP_DOMAIN_UNVERIFIED');
      }
      const last = parsed[parsed.length - 1]!;
      if (spec.kind === 'INTEGRAL') {
        if (requireC && !this.hasFreeIntegrationConstant(expressions[expressions.length - 1])) {
          return result('INCONSISTENT', 'MATH_INTEGRATION_CONSTANT_MISSING');
        }
        const status = compare(derivative(last), derivative(expected),'INTEGRAL_FINAL_DERIVATIVES');
        return result(status, status === 'VERIFIED' ? '' : status === 'INCONSISTENT' ? 'MATH_INTEGRAL_INCONSISTENT' : 'MATH_DOMAIN_UNVERIFIED');
      }
      const status = compare(last, expected,'FINAL_EXPRESSION');
      return result(status, status === 'VERIFIED' ? '' : status === 'INCONSISTENT' ? 'MATH_FINAL_INCONSISTENT' : 'MATH_DOMAIN_UNVERIFIED');
    } catch { return result('UNVERIFIABLE', 'MATH_COMPLEXITY_LIMIT', 'NONE'); }
  }

  /**
   * Normaliza expresiones matemáticas elementales, cálculo y LaTeX a representación estándar.
   */
  static normalizeExpression(expr: string): string {
    let clean = String(expr || '').trim().replace(/[·×]/g,'*').replace(/\bsen(?=\s*\()/gi,'sin');
    // Never concatenate separate numerical tokens when removing whitespace.
    if (/\d\s+\d/.test(clean)) return 'INVALID_NUMERIC_WHITESPACE';

    // Reemplazos de sintaxis LaTeX frecuente
    clean = clean.replace(/\\cdot/g, '*');
    clean = clean.replace(/\\times/g, '*');
    clean = clean.replace(/\\div/g, '/');
    clean = clean.replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, '(($1)/($2))');
    clean = clean.replace(/\\left\(/g, '(').replace(/\\right\)/g, ')');
    clean = clean.replace(/\\left\[/g, '(').replace(/\\right\]/g, ')');
    clean = clean.replace(/\\pm/g, '+-');
    clean = clean.replace(/\\pi\b/g, '(Math.PI)');
    clean = clean.replace(/\\sqrt\{([^}]+)\}/g, 'sqrt($1)');

    // Funciones LaTeX con barra invertida
    clean = clean.replace(/\\(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|ln|log|exp|abs)\b/g, '$1');

    // Símbolos tipográficos y constantes
    clean = clean.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
    clean = clean.replace(/²/g, '^2').replace(/³/g, '^3');
    clean = clean.replace(/π/g, '(Math.PI)');

    // Manejo de comas decimales: 3,5 -> 3.5 (cuando está rodeado de dígitos)
    clean = clean.replace(/(\d+),(\d+)/g, '$1.$2');

    // Quitar espacios redundantes antes de procesar multiplicaciones implícitas
    clean = clean.replace(/\s+/g, '');
    // Expand numeric scientific notation exactly before the implicit-multiplication
    // rule can misread the e as Euler's constant (1e3 must become 1000).
    clean = expandScientificNotation(clean);

    // Multiplicación implícita controlada
    clean = clean.replace(/(\d)([a-zA-Z])/g, '$1*$2');
    clean = clean.replace(/(\d)\(/g, '$1*(');
    clean = clean.replace(/\)(\d)/g, ')*$1');
    clean = clean.replace(/\)\(/g, ')*(');
    clean = clean.replace(/\)([a-zA-Z])/g, ')*$1');
    clean = clean.replace(/\bx\(/gi, 'x*(');

    // Estandarizar potencias a sintaxis estándar
    clean = clean.replace(/\^/g, '**');

    // Mapear funciones estándar
    clean = clean.replace(/(?<!Math\.)\b(asin|acos|atan|sinh|cosh|tanh|sin|cos|tan|exp|sqrt|abs|ln|log)\(/g, (_m, fn) => {
      if (fn === 'ln' || fn === 'log') return 'log(';
      return `${fn}(`;
    });

    // e^x o e**(x)
    clean = clean.replace(/(?<!Math\.)\be\*\*([a-zA-Z0-9]+|\([^\)]+\))/g, 'exp($1)');

    return clean;
  }

  /**
   * Detecta si una expresión contiene la constante de integración indeterminada (+ C o - C).
   */
  static hasConstantOfIntegration(expr: string): boolean {
    const raw = String(expr || '').trim();
    return /[+\-]\s*[cC]\b/.test(raw) || /\+\s*constante/i.test(raw);
  }

  /**
   * True only when C remains a nonzero scalar additive term independent of x.
   * Unsupported forms containing C abstain instead of satisfying the requirement.
   */
  static hasFreeIntegrationConstant(expr: string): boolean {
    const terms = splitTopLevelAdditiveTerms(String(expr || '').trim());
    if (!terms) return false;
    let coefficient = ZERO;
    let found = false;
    for (const term of terms) {
      const parsed = integrationConstantCoefficient(term);
      if (parsed) {
        coefficient = fadd(coefficient, parsed);
        found = true;
      } else if (hasStandaloneConstantSymbol(term)) {
        // C multiplied by x, nested non-additively, or otherwise outside the
        // narrow auditable form is not accepted as a free integration constant.
        return false;
      }
    }
    return found && coefficient.n !== 0n;
  }

  /**
   * Elimina la constante de integración (+ C) para comparar familias de primitivas.
   */
  static stripConstantOfIntegration(expr: string): string {
    const terms = splitTopLevelAdditiveTerms(String(expr || '').trim());
    if (!terms) return String(expr || '').trim();
    const remaining = terms.filter(term => integrationConstantCoefficient(term) === null);
    if (!remaining.length) return '0';
    return remaining.map((term, index) => {
      const normalized = term.trim();
      if (index === 0) return normalized.replace(/^\+/, '');
      return normalized.startsWith('-') ? `-${normalized.slice(1)}` : `+${normalized.replace(/^\+/, '')}`;
    }).join('').trim();
  }

  /**
   * Valida que una expresión normalizada contenga únicamente operaciones y funciones matemáticas seguras.
   */
  private static isSafeEvaluationExpression(norm: string): boolean {
    const stripped = norm.replace(/Math\.(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|exp|log|sqrt|abs|PI|E)/g, '')
      .replace(/\b(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|exp|log|ln|sqrt|abs|PI|E)\b/g, '');
    return /^[0-9x+\-*/().*,\s]+$/i.test(stripped);
  }

  /**
   * Intenta evaluar una expresión estrictamente numérica (aritmética y constantes).
   * Seguro: utiliza SafeExpressionEvaluator sin new Function().
   */
  static evaluateNumeric(expr: string): number | null {
    const raw = String(expr || '').trim();
    const sanitizedPercent = raw.replace(/(\d+(\.\d+)?)%/g, '($1/100)');
    const norm = this.normalizeExpression(sanitizedPercent);
    if (!this.isSafeEvaluationExpression(norm)) {
      return null;
    }
    // No debe contener variable x
    if (/\bx\b/i.test(norm)) {
      return null;
    }
    const val = SafeExpressionEvaluator.evaluate(norm);
    if (typeof val === 'number' && !isNaN(val) && isFinite(val)) {
      return val;
    }
    return null;
  }

  /**
   * Comprueba si dos valores numéricos o fraccionarios son equivalentes (ej. 1/2 == 0.5 == 50% == 2/4).
   */
  static areNumericallyEquivalent(a: string, b: string): boolean {
    const valA = this.evaluateNumeric(a);
    const valB = this.evaluateNumeric(b);
    if (valA === null || valB === null) return false;
    return Math.abs(valA - valB) < this.EPSILON;
  }

  /**
   * Evalúa una expresión algebraica o trascendental en una variable 'x' en un punto dado.
   * Seguro: utiliza SafeExpressionEvaluator sin new Function().
   */
  static evaluateAlgebraicAt(expr: string, xVal: number): number | null {
    const cleanExpr = this.stripConstantOfIntegration(expr);
    const norm = this.normalizeExpression(cleanExpr);
    if (!this.isSafeEvaluationExpression(norm)) {
      return null;
    }
    const val = SafeExpressionEvaluator.evaluate(norm, xVal);
    if (typeof val === 'number' && !isNaN(val) && isFinite(val)) {
      return val;
    }
    return null;
  }

  /**
   * Prueba igualdad racional en x. Fuera de ese dominio devuelve false,
   * excepto la identidad trigonométrica explícita conservada por compatibilidad.
   */
  static areAlgebraicallyEquivalent(exprA: string, exprB: string, testPoints?: number[]): boolean {
    // Kept for signature compatibility; sample points are not a proof.
    void testPoints;
    const a = this.normalizeExpression(this.stripConstantOfIntegration(exprA).replace(/(\d+(?:\.\d+)?)%/g, '($1/100)'));
    const b = this.normalizeExpression(this.stripConstantOfIntegration(exprB).replace(/(\d+(?:\.\d+)?)%/g, '($1/100)'));
    const exact = exactComparison(exactExpression(a), exactExpression(b));
    if (exact !== 'UNVERIFIABLE') return exact === 'VERIFIED';
    // This single classical identity is explicit, not inferred by sampling.
    const identity = (v: string) => /^(sin\(x\)\*\*2\+cos\(x\)\*\*2|cos\(x\)\*\*2\+sin\(x\)\*\*2)$/.test(v);
    return (identity(a) && b === '1') || (identity(b) && a === '1');
  }

  /**
   * Determina si dos antiderivadas / integrales indefinidas son equivalentes.
   */
  static areIntegralsEquivalent(studentExpr: string, expectedExpr: string): {
    isEquivalent: boolean;
    missingConstant: boolean;
  } {
    const expectedHasC = this.hasConstantOfIntegration(expectedExpr);
    const studentHasC = this.hasConstantOfIntegration(studentExpr);

    const missingConstant = expectedHasC && !studentHasC;
    const isEquivalent = this.verifyResponse(studentExpr, { kind: 'INTEGRAL', expectedExpression: expectedExpr }).status === 'VERIFIED';

    return {
      isEquivalent,
      missingConstant
    };
  }

  /**
   * Verifica la derivada en el dominio racional admitido. No usa muestreo finito
   * como prueba de una identidad ni acepta funciones fuera de ese dominio.
   */
  static isDerivativeEquivalent(studentDerivativeExpr: string, originalFunctionExpr: string): boolean {
    return this.verifyResponse(studentDerivativeExpr, {
      kind: 'DERIVATIVE', expectedExpression: studentDerivativeExpr, sourceExpression: originalFunctionExpr
    }).status === 'VERIFIED';
  }

  /**
   * Extrae pasos de un procedimiento a partir del texto del estudiante.
   */
  static parseSteps(text: string): string[] {
    const extracted = this.extractResponseExpressions(text);
    if (extracted.length) return extracted;
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const steps: string[] = [];

    for (const line of lines) {
      if (line.includes('=')) {
        const parts = line.split('=').map(p => p.trim()).filter(Boolean);
        if (parts.length > 2) {
          for (let i = 0; i < parts.length; i++) {
            const p = parts[i];
            if (i === 0 && /^[a-zA-Z](?:\([a-zA-Z0-9_]+\))?$/.test(p)) {
              continue;
            }
            steps.push(p);
          }
          continue;
        }
      }

      let clean = line.replace(/^=\s*/, '');
      if (/^[a-zA-Z](?:\([a-zA-Z0-9_]+\))?\s*=\s*/.test(clean)) {
        clean = clean.replace(/^[a-zA-Z](?:\([a-zA-Z0-9_]+\))?\s*=\s*/, '');
      }
      if (clean.length > 0) {
        steps.push(clean);
      }
    }
    return steps;
  }

  /**
   * Audita determinísticamente un procedimiento matemático completo paso a paso.
   */
  static auditProcedure(studentResponseRaw: string, expectedFinalSolution?: string): MathProcedureAuditDto {
    const rawSteps = this.parseSteps(studentResponseRaw);
    const steps: MathStepAuditDto[] = [];
    let validUntil = 0;
    let isPureMath = true;
    let isCalculus = false;
    let missingConstant = false;

    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i];
      const norm = this.normalizeExpression(raw);
      const isNum = this.evaluateNumeric(raw) !== null;
      const isAlgOrCalc = this.isSafeEvaluationExpression(this.normalizeExpression(this.stripConstantOfIntegration(raw)));

      if (/Math\.(sin|cos|tan|exp|log|sinh|cosh|tanh)|[+\-]\s*[cC]\b/i.test(norm) || this.hasConstantOfIntegration(raw)) {
        isCalculus = true;
      }

      if (!isNum && !isAlgOrCalc) {
        isPureMath = false;
      }

      if (i === 0) {
        steps.push({
          stepIndex: 1,
          rawExpression: raw,
          normalizedExpression: norm,
          isEquivalentToPrevious: true
        });
        validUntil = 1;
        continue;
      }

      const prev = steps[i - 1];
      let isEq = this.areAlgebraicallyEquivalent(prev.rawExpression, raw);

      if (!isEq && (this.hasConstantOfIntegration(prev.rawExpression) || this.hasConstantOfIntegration(raw))) {
        const intRes = this.areIntegralsEquivalent(raw, prev.rawExpression);
        if (intRes.isEquivalent) {
          isEq = true;
        }
      }

      if (isEq) {
        steps.push({
          stepIndex: i + 1,
          rawExpression: raw,
          normalizedExpression: norm,
          isEquivalentToPrevious: true
        });
        if (validUntil === i) validUntil = i + 1;
      } else {
        steps.push({
          stepIndex: i + 1,
          rawExpression: raw,
          normalizedExpression: norm,
          isEquivalentToPrevious: false,
          detectedErrorDescription: `La expresión no conserva la equivalencia matemática del paso anterior (${prev.rawExpression} ≠ ${raw}).`
        });
      }
    }

    let finalMatches = false;
    if (expectedFinalSolution && steps.length > 0) {
      const last = steps[steps.length - 1].rawExpression;
      
      if (this.hasConstantOfIntegration(expectedFinalSolution) || this.hasConstantOfIntegration(last)) {
        isCalculus = true;
        const intAudit = this.areIntegralsEquivalent(last, expectedFinalSolution);
        finalMatches = intAudit.isEquivalent;
        missingConstant = intAudit.missingConstant;
      } else {
        finalMatches = this.areAlgebraicallyEquivalent(last, expectedFinalSolution);
      }
    }

    return {
      isPureMath,
      totalSteps: steps.length,
      finalAnswerMatches: finalMatches,
      procedureValidUntilStep: validUntil,
      isCalculus,
      missingConstantOfIntegration: missingConstant,
      steps
    };
  }
}
