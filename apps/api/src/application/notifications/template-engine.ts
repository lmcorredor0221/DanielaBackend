export interface TemplateContext {
  studentName?: string;
  teacherName?: string;
  workshopTitle?: string;
  subjectName?: string;
  grade?: string | number;
  reason?: string;
  link?: string;
  [key: string]: any;
}

export interface RenderedTemplate {
  title: string;
  body: string;
  html: string;
}

const TEMPLATES: Record<string, Record<string, (ctx: TemplateContext) => RenderedTemplate>> = {
  es: {
    grade_published: (ctx) => ({
      title: `Calificación publicada en «${ctx.workshopTitle || 'el taller'}»`,
      body: `Hola ${ctx.studentName || 'Estudiante'}, tu docente ha publicado tu calificación final: ${ctx.grade || '5.0'} / 5.0.`,
      html: `<h2>Calificación Publicada</h2><p>Hola <b>${ctx.studentName || 'Estudiante'}</b>,</p><p>Tu docente ha confirmado y publicado tu nota en <b>${ctx.workshopTitle || 'el taller'}</b>:</p><p style="font-size:18px;font-weight:bold;color:#16a34a">Nota: ${ctx.grade || '5.0'} / 5.0</p>${ctx.link ? `<p><a href="${ctx.link}">Ver retroalimentación en tu perfil</a></p>` : ''}`
    }),
    reminder_due: (ctx) => ({
      title: `Recordatorio: «${ctx.workshopTitle || 'el taller'}» próximo a vencer`,
      body: `Hola ${ctx.studentName || 'Estudiante'}, recuerda completar tus actividades antes de la fecha límite.`,
      html: `<h2>Recordatorio de Taller</h2><p>Hola <b>${ctx.studentName || 'Estudiante'}</b>,</p><p>Te recordamos continuar tu taller en <b>${ctx.workshopTitle || 'el taller'}</b> antes de la fecha límite.</p>${ctx.link ? `<p><a href="${ctx.link}">Continuar sesión</a></p>` : ''}`
    }),
    intervention_recommended: (ctx) => ({
      title: `Recomendación docente en «${ctx.subjectName || 'tu materia'}»`,
      body: `Tu docente te sugiere reforzar: ${ctx.reason || 'conceptos clave de la asignatura'}.`,
      html: `<h2>Intervención Pedagógica</h2><p>Hola <b>${ctx.studentName || 'Estudiante'}</b>,</p><p>Tu docente te recomienda reforzar: <b>${ctx.reason || 'conceptos clave'}</b>.</p>${ctx.link ? `<p><a href="${ctx.link}">Abrir recursos de refuerzo</a></p>` : ''}`
    }),
    general_info: (ctx) => ({
      title: ctx.title || 'Notificación del sistema',
      body: ctx.body || 'Tienes una nueva notificación.',
      html: `<h2>Notificación</h2><p>${ctx.body || 'Tienes una nueva notificación.'}</p>${ctx.link ? `<p><a href="${ctx.link}">Ver más</a></p>` : ''}`
    })
  },
  en: {
    grade_published: (ctx) => ({
      title: `Grade published in "${ctx.workshopTitle || 'workshop'}"`,
      body: `Hello ${ctx.studentName || 'Student'}, your teacher published your final grade: ${ctx.grade || '5.0'} / 5.0.`,
      html: `<h2>Grade Published</h2><p>Hello <b>${ctx.studentName || 'Student'}</b>,</p><p>Your teacher has published your grade in <b>${ctx.workshopTitle || 'workshop'}</b>:</p><p style="font-size:18px;font-weight:bold;color:#16a34a">Grade: ${ctx.grade || '5.0'} / 5.0</p>${ctx.link ? `<p><a href="${ctx.link}">View feedback in your profile</a></p>` : ''}`
    }),
    reminder_due: (ctx) => ({
      title: `Reminder: "${ctx.workshopTitle || 'workshop'}" due soon`,
      body: `Hello ${ctx.studentName || 'Student'}, remember to complete your work before the deadline.`,
      html: `<h2>Workshop Reminder</h2><p>Hello <b>${ctx.studentName || 'Student'}</b>,</p><p>Remember to continue your workshop in <b>${ctx.workshopTitle || 'workshop'}</b> before the deadline.</p>${ctx.link ? `<p><a href="${ctx.link}">Continue session</a></p>` : ''}`
    }),
    intervention_recommended: (ctx) => ({
      title: `Teacher recommendation in "${ctx.subjectName || 'your course'}"`,
      body: `Your teacher recommends reinforcing: ${ctx.reason || 'key concepts'}.`,
      html: `<h2>Pedagogical Intervention</h2><p>Hello <b>${ctx.studentName || 'Student'}</b>,</p><p>Your teacher suggests reinforcing: <b>${ctx.reason || 'key concepts'}</b>.</p>${ctx.link ? `<p><a href="${ctx.link}">Open reinforcement resources</a></p>` : ''}`
    }),
    general_info: (ctx) => ({
      title: ctx.title || 'System Notification',
      body: ctx.body || 'You have a new notification.',
      html: `<h2>Notification</h2><p>${ctx.body || 'You have a new notification.'}</p>${ctx.link ? `<p><a href="${ctx.link}">View more</a></p>` : ''}`
    })
  }
};

export function renderNotificationTemplate(
  templateKey: string,
  lang: string = 'es',
  context: TemplateContext = {}
): RenderedTemplate {
  const langKey = lang.toLowerCase().startsWith('en') ? 'en' : 'es';
  const group = TEMPLATES[langKey] || TEMPLATES.es;
  const renderer = group[templateKey] || group.general_info;
  return renderer(context);
}
