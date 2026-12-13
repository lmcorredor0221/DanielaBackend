import test from 'node:test';
import assert from 'node:assert/strict';
import seed from '../../../scripts/seed-andina-pedagogical.cjs';

test('Análisis Matemático II reconstruye las seis competencias y las alineaciones del baseline', () => {
  const manifest = seed.loadManifest();
  const [course] = seed.selectCourses(manifest, ['sub_amat2']);
  const expectedCompetencies = {
    'comp_2440dd9a-638a-415f-b74e-6e1e4c8b7c12': 'Resolución de problemas con propiedades de la integral de Riemann-Stieltjes',
    'comp_a2a2a343-adc2-45af-a9ea-60c35299f13b': 'Redacción de escritos matemáticos con notación de Riemann-Stieltjes',
    'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2': 'Interpretación y razonamiento sobre integrabilidad',
    'comp_d9ca8123-c738-48ca-af67-7d8ac41165ba': 'Integración de conceptos y herramientas para demostrar propiedades de integrales',
    'comp_df315fe3-5190-4800-a1dd-840ae4e0feb6': 'Formulación y justificación de hipótesis matemáticas',
    'comp_e78a64cd-c236-4ecb-9658-0bf895507aa1': 'Construcción de demostraciones matemáticas rigurosas'
  };
  assert.deepEqual(Object.fromEntries(course.competencies.map(item => [item.id, item.name])), expectedCompetencies);
  assert.equal(course.concepts.length, 8);
  assert.equal(course.learningObjectives.length, 6);
  assert.equal(course.curriculumCriteria.length, 6);
  assert.equal(course.competencies.some(item => item.id === 'comp_amat2_demostracion_rigurosa'), false);

  const expectedLinks = {
    concepts: {
      con_amat2_riemann_stieltjes: 'comp_2440dd9a-638a-415f-b74e-6e1e4c8b7c12',
      con_amat2_funciones_integrables: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2',
      con_amat2_calculo_integrales: 'comp_2440dd9a-638a-415f-b74e-6e1e4c8b7c12',
      con_amat2_teorema_fundamental: 'comp_d9ca8123-c738-48ca-af67-7d8ac41165ba',
      con_amat2_sucesiones_funciones: 'comp_df315fe3-5190-4800-a1dd-840ae4e0feb6',
      con_amat2_convergencia: 'comp_df315fe3-5190-4800-a1dd-840ae4e0feb6',
      con_amat2_uniforme_consecuencias: 'comp_d9ca8123-c738-48ca-af67-7d8ac41165ba',
      con_amat2_lebesgue: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2'
    },
    learningObjectives: {
      obj_amat2_hipotesis: 'comp_df315fe3-5190-4800-a1dd-840ae4e0feb6',
      obj_amat2_determinar_integrabilidad: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2',
      obj_amat2_demostrar_propiedades: 'comp_d9ca8123-c738-48ca-af67-7d8ac41165ba',
      obj_amat2_identificar_integrables: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2',
      obj_amat2_redaccion_rds: 'comp_a2a2a343-adc2-45af-a9ea-60c35299f13b',
      obj_amat2_propiedades_rds: 'comp_2440dd9a-638a-415f-b74e-6e1e4c8b7c12'
    },
    curriculumCriteria: {
      crit_amat2_hipotesis: 'comp_df315fe3-5190-4800-a1dd-840ae4e0feb6',
      crit_amat2_determinar_integrabilidad: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2',
      crit_amat2_demostrar_propiedades: 'comp_d9ca8123-c738-48ca-af67-7d8ac41165ba',
      crit_amat2_identificar_integrables: 'comp_cd94dc40-84d4-4c4a-a27d-42f4118d19f2',
      crit_amat2_redaccion_rds: 'comp_a2a2a343-adc2-45af-a9ea-60c35299f13b',
      crit_amat2_propiedades_rds: 'comp_2440dd9a-638a-415f-b74e-6e1e4c8b7c12'
    }
  };
  for (const [collection, links] of Object.entries(expectedLinks)) {
    const rows = course[collection];
    assert.deepEqual(Object.fromEntries(rows.map(item => [item.id, item.competencyIds[0]])), links, `${collection} alignments`);
    assert.ok(rows.every(item => item.competencyIds.length === 1
      && (typeof item.competencyIds[0] === 'string' || item.competencyIds[0].origin === 'EXPLICIT')));
  }
});
