/**
 * Contratos de Gestión Académica (Slice 2 · §5)
 */

export interface AcademicPeriodDto {
  id: string;
  tenantId: string;
  name: string; // ej. "2026-1", "2026-2"
  current: boolean;
  startDate: number;
  endDate: number;
  lifecycleStatus?: AcademicPeriodLifecycleStatus;
}

export type AcademicPeriodLifecycleStatus = 'PREPARING' | 'ACTIVE' | 'CLOSED' | 'ARCHIVED';
export type AcademicScopeResolution = 'LEGACY_TEMPLATE' | 'RESOLVED' | 'UNRESOLVED';
export type SubjectOfferingStatus = 'PREPARING' | 'ACTIVE' | 'CLOSED' | 'ARCHIVED';

export interface SubjectOfferingDto {
  id: string;
  tenantId: string;
  subjectId: string;
  periodId: string;
  sourceOfferingId: string | null;
  status: SubjectOfferingStatus;
  revision: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface SubjectDto {
  id: string;
  tenantId: string;
  facultyId: string;
  code: string; // ej. "MAT101"
  name: string; // ej. "Matemáticas Básicas"
  credits: number;
  gradeLevel?: string | null;
  defaultSectionCapacity?: number | null;
}

export interface ScheduleDto {
  days: string; // ej. "Mar/Jue", "Lun/Mié"
  startTime: string; // ej. "10:00"
  endTime: string; // ej. "12:00"
  classroom: string; // ej. "Aula 204"
}

export interface ClassSectionDto {
  id: string;
  tenantId: string;
  subjectId: string;
  groupName: string; // ej. "A", "B"
  periodId: string;
  schedule: ScheduleDto;
  teacherId: string | null; // Exactamente un docente responsable en V1
  capacity: number;
  enrolledCount: number;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
}

export interface EnrollmentDto {
  id: string;
  tenantId: string;
  studentId: string;
  subjectId: string;
  sectionId: string | null; // Null si está pendiente de asignación de grupo
  status: 'ACTIVE' | 'PENDING_GROUP' | 'WITHDRAWN';
  enrolledAt: number;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
}
