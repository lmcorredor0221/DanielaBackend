import crypto from 'node:crypto';
import { seedGradingFixture } from './grading-fixture.js';

const id = (f: any, label: string) => `${f.tenant}_gauss_${label}`;

async function addStudent(pool: any, f: any, label: string, status = 'ACTIVE') {
  const studentId = id(f, label);
  await pool.query(
    "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'estudiante','local','ACTIVE',$4)",
    [studentId, f.tenant, `${studentId}@fixture.invalid`, Date.now()]
  );
  await pool.query(
    'INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id(f, `enr_${label}`), f.tenant, studentId, f.subject, f.section, status, Date.now()]
  );
  return studentId;
}

async function addSession(pool: any, f: any, studentId: string, label: string, version = 1) {
  const sessionId = id(f, `ses_${label}`);
  const now = Date.now();
  await pool.query(
    `INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,version)
     VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5,$6)`,
    [sessionId, f.tenant, studentId, f.assignments[0].assignmentId, now, version]
  );
  return sessionId;
}

async function addEvaluation(pool: any, f: any, studentId: string, sessionId: string, label: string,
  input: { status?: string; revision?: number; reviewedSessionRevision?: number | null; score?: number; createdAt?: number } = {}) {
  const evalId = id(f, `eval_${label}`);
  const revision = input.revision ?? 1;
  const now = Date.now();
  await pool.query(
    `INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,ai_proposed_level,ai_confidence,
      ai_suggested_score,ai_rationale,created_at,review_revision,reviewed_session_revision,final_score,decision,reasons)
     VALUES($1,$2,$3,$4,$5,$6,1,100,$7,'synthetic cohort fixture',$8,$9,$10,$7,'PENDING_REVIEW','{}')`,
    [evalId, f.tenant, f.assignments[0].assignmentId, studentId, sessionId, input.status ?? 'PUBLISHED', input.score ?? 3,
      input.createdAt ?? now, revision, input.reviewedSessionRevision === undefined ? revision : input.reviewedSessionRevision]
  );
  return evalId;
}

async function addPublishedGrade(pool: any, f: any, studentId: string, sessionId: string, label: string, score: number,
  options: { evaluationRevision?: number; reviewedSessionRevision?: number | null; revisionSessionId?: string } = {}) {
  const evaluationRevision = options.evaluationRevision ?? 1;
  const evalId = await addEvaluation(pool, f, studentId, sessionId, label, {
    status: 'PUBLISHED', revision: evaluationRevision, reviewedSessionRevision: options.reviewedSessionRevision, score
  });
  const gradeRevisionId = id(f, `grev_${label}`);
  const now = Date.now();
  await pool.query(
    `INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
     VALUES($1,$2,$3,1,$4,$4,$5,'synthetic published grade',$6,$7)`,
    [f.tenant, gradeRevisionId, options.revisionSessionId ?? sessionId, score,
      JSON.stringify({ reviewRevision: evaluationRevision, sourceSessionRevision: 1 }), f.teacher, now]
  );
  const gradeId = id(f, `grade_${label}`);
  await pool.query(
    `INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at,
      grade_revision_id,grade_revision,base_score,base_revision_id)
     VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,1,$6,$8)`,
    [gradeId, f.tenant, f.assignments[0].assignmentId, studentId, f.section, score, now, gradeRevisionId]
  );
  return { gradeId, gradeRevisionId, evalId };
}

/** Extends, without modifying, the shared grading fixture's default behavior. */
export async function seedCohortFixture(pool: any) {
  const f: any = await seedGradingFixture(pool, `gauss_${crypto.randomBytes(4).toString('hex')}`, { workshopCount: 1 });
  const now = Date.now();
  f.formerTeacher = id(f, 'former_teacher');
  await pool.query(
    "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'docente','local','ACTIVE',$4)",
    [f.formerTeacher, f.tenant, `${f.formerTeacher}@fixture.invalid`, now]
  );
  await pool.query(
    `INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,reason,created_by,created_at)
     VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,NULL,NULL,$6,$5),
           ($1,$7,$3,$8,'HISTORICAL_ACCESS','ADMIN_APPROVED',$5,$9,'Acceso histórico de fixture',$6,$5)`,
    [f.tenant, id(f, 'current_teacher_grant'), f.section, f.teacher, now - 60000, f.admin,
      id(f, 'former_teacher_grant'), f.formerTeacher, now - 1]
  );

  f.publishedStudents = [f.student];
  for (const label of ['official2', 'official3', 'official4', 'official5']) {
    f.publishedStudents.push(await addStudent(pool, f, label));
  }
  const retired = await addStudent(pool, f, 'retired', 'WITHDRAWN');
  f.retiredStudent = retired;
  f.publishedStudents.push(retired);
  f.pendingStudent = await addStudent(pool, f, 'pending');
  f.unpublishedStudent = await addStudent(pool, f, 'unpublished');
  f.notStartedStudent = await addStudent(pool, f, 'not_started');
  f.revisionPendingStudent = await addStudent(pool, f, 'revision_pending');
  f.integrityStudent = await addStudent(pool, f, 'integrity');

  const scores = [1, 2, 3, 4, 5, 4];
  const grades: any[] = [];
  for (let i = 0; i < f.publishedStudents.length; i++) {
    const studentId = f.publishedStudents[i];
    const sessionId = await addSession(pool, f, studentId, `official${i}`);
    grades.push(await addPublishedGrade(pool, f, studentId, sessionId, `official${i}`, scores[i]));
  }
  const pendingSession = await addSession(pool, f, f.pendingStudent, 'pending');
  await addEvaluation(pool, f, f.pendingStudent, pendingSession, 'pending', { status: 'PENDING_REVIEW', revision: 1 });
  const unpublishedSession = await addSession(pool, f, f.unpublishedStudent, 'unpublished');
  await addEvaluation(pool, f, f.unpublishedStudent, unpublishedSession, 'unpublished', { status: 'PUBLISHED', revision: 1 });
  const revisionSession = await addSession(pool, f, f.revisionPendingStudent, 'revision_pending', 1);
  grades.push(await addPublishedGrade(pool, f, f.revisionPendingStudent, revisionSession, 'revision_pending', 3));
  const pendingRevisionSession = await addSession(pool, f, f.revisionPendingStudent, 'revision_pending_new', 2);
  await pool.query('UPDATE learning_sessions SET started_at=$3 WHERE tenant_id=$1 AND id=$2', [f.tenant, pendingRevisionSession, Date.now() + 2000]);
  await addEvaluation(pool, f, f.revisionPendingStudent, pendingRevisionSession, 'revision_pending_new', {
    status: 'PENDING_REVIEW', revision: 2, reviewedSessionRevision: 1, createdAt: Date.now() + 3000
  });
  const integritySession = await addSession(pool, f, f.integrityStudent, 'integrity');
  const wrongSession = await addSession(pool, f, f.student, 'wrong_revision_owner');
  grades.push(await addPublishedGrade(pool, f, f.integrityStudent, integritySession, 'integrity', 3, { revisionSessionId: wrongSession }));
  f.grades = grades;
  // seedGradingFixture owns the academic period ID and does not use this helper's gauss_ prefix.
  f.periodId = `${f.tenant}_period`;
  return f;
}
