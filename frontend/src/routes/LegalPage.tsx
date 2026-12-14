import { useEffect, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import {
  Building2,
  CreditCard,
  DatabaseBackup,
  Download,
  KeyRound,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import Logo from "@/components/brand/Logo";
import { SUPPORT_EMAIL } from "@/lib/support";

const PROVIDER_TRADE_NAME = "Kovasuite";
// Versión y fecha comunes del Aviso de privacidad, los Términos y la Política
// de cookies. Cambiarlas juntas cuando cambie cualquiera de los tres textos.
const LEGAL_VERSION = "1.4";
const LEGAL_UPDATED = "13 de diciembre de 2026";

type LegalPageProps = {
  variant: "privacy" | "terms" | "security" | "cookies";
};

type SectionContent = {
  heading: string;
  body: string[];
  table?: {
    caption: string;
    columns: string[];
    rows: string[][];
  };
};

type CardIcon = "separate" | "passwords" | "backups" | "payments" | "offline" | "export";

type CardContent = {
  icon: CardIcon;
  title: string;
  body: string;
};

type VariantContent = {
  eyebrow: string;
  title: string;
  intro: string;
  lastUpdated: string;
  /** Resumen para el dueño, antes de las secciones. */
  cards?: CardContent[];
  sections: SectionContent[];
  /** Detalle técnico plegado al final. */
  details?: { summary: string; sections: SectionContent[] };
};

const CARD_ICONS: Record<CardIcon, LucideIcon> = {
  separate: Building2,
  passwords: KeyRound,
  backups: DatabaseBackup,
  payments: CreditCard,
  offline: WifiOff,
  export: Download,
};

const content: Record<LegalPageProps["variant"], VariantContent> = {
  privacy: {
    eyebrow: `Legal · Versión ${LEGAL_VERSION}`,
    title: "Aviso de privacidad integral",
    intro:
      "Este aviso describe qué datos personales tratamos al prestar el servicio, para qué los utilizamos y cómo solicitar su acceso, corrección o eliminación. Incluye el tratamiento asociado a WhatsApp cuando un negocio autoriza esa conexión.",
    lastUpdated: LEGAL_UPDATED,
    sections: [
      {
        heading: "I. Propósito de este documento",
        body: [
          "Este aviso se aplica a los datos de las cuentas de Kova y a los que los negocios registran para operar el servicio. La sección de WhatsApp describe únicamente la conexión que un negocio autorice; este aviso no activa esa función ni sustituye el aviso que cada negocio debe proporcionar a sus propios clientes.",
        ],
      },
      {
        heading: "II. Responsable y contacto",
        body: [
          `El servicio Kova se presta bajo el nombre comercial ${PROVIDER_TRADE_NAME}. Para asuntos relacionados con el tratamiento de datos personales, derechos ARCO, revocación del consentimiento o dudas sobre este Aviso de Privacidad, puedes comunicarte a ${SUPPORT_EMAIL}.`,
        ],
      },
      {
        heading: "III. Datos personales que se recaban",
        body: [
          "3.1 Datos de identificación y contacto:",
          "• Correo electrónico.",
          "• Nombre del negocio.",
          "• Contraseña.",
          "3.2 Datos financieros y de pago:",
          "• Datos de medios de pago (tarjeta de crédito/débito procesados por proveedores certificados PCI-DSS).",
          "• Historial de transacciones comerciales dentro de la plataforma.",
          "3.3 Datos técnicos y de uso:",
          "• Dirección IP.",
          "• Navegador.",
          "• Datos de uso de la plataforma, medidos por Kova para mejorar el servicio.",
          "• Cookies y almacenamiento del navegador (ver Política de cookies).",
          "3.4 Contenido generado por el usuario:",
          "• Imágenes y fotografías de productos subidas voluntariamente.",
          "• Catálogos, inventarios y descripciones de productos.",
          "• Registros de ventas, reportes y datos operacionales del negocio.",
          "3.5 Datos de la conexión con WhatsApp y Meta, cuando el negocio la autoriza:",
          "• Identificadores de la cuenta de WhatsApp del negocio y del número comercial autorizado, estado de la conexión y permisos de atención.",
          "• Números de contacto, texto de mensajes recibidos y borradores o respuestas del negocio, identificadores y tipos de mensaje, fechas y estados de envío, entrega o lectura que Meta comunique.",
          "• Credenciales de autorización de la conexión, almacenadas cifradas en el servidor. Los códigos temporales de autorización se usan para completar la conexión y no forman parte de la exportación del negocio.",
          "• Si el dueño autoriza conservar su número en WhatsApp Business mediante coexistencia: contactos e historial de la cuenta comercial que Meta permita compartir, y mensajes enviados desde la app del celular para reflejarlos en la bandeja de Kova. El dueño puede rechazar compartir el historial en Meta.",
          "La integración sólo recibe los datos de la cuenta comercial autorizada que Meta entregue; no accede a otras cuentas del teléfono ni descarga imágenes, audios, videos o documentos recibidos por WhatsApp. Puede conservar el tipo de un mensaje sin guardar su archivo.",
          "3.6 Datos que no solicitamos de forma obligatoria para crear una cuenta:",
          "• Datos biométricos.",
          "• Datos de salud.",
          "• Orientación sexual, religión, opiniones políticas u origen racial.",
          "• Fecha de nacimiento.",
          "• Dirección física del usuario.",
          "El texto que una persona incluya voluntariamente en una conversación puede contener información adicional. Evita enviar datos sensibles o información que no sea necesaria para la atención del negocio.",
        ],
      },
      {
        heading: "IV. Finalidades del tratamiento",
        body: [
          "4.1 Finalidades primarias (necesarias para la relación contractual):",
          "1. Crear, verificar y administrar la cuenta del usuario en la plataforma Kova.",
          "2. Enviar correos transaccionales (verificación, facturación, recuperación de cuenta).",
          "3. Enviar notificaciones técnicas, actualizaciones de servicio y alertas de seguridad.",
          "4. Dar atención a solicitudes de soporte técnico y servicio al cliente.",
          "5. Cumplir obligaciones legales, fiscales o regulatorias aplicables.",
          "6. Cuando el negocio autorice WhatsApp: conectar su cuenta y número comercial, recibir conversaciones, permitir respuestas confirmadas por su personal autorizado y consultar los estados de entrega. Los mensajes de este flujo no se utilizan para publicidad, venta de datos ni entrenamiento de modelos de inteligencia artificial.",
          "4.2 Finalidades secundarias (puede revocar en cualquier momento):",
          "7. Enviar comunicaciones de marketing, novedades y promociones de Kova.",
          "8. Realizar encuestas de satisfacción y estudios de mercado.",
          "9. Analizar el uso de la plataforma para mejorar funcionalidades.",
          "10. Compartir contenido de éxito o casos de uso (siempre con consentimiento expreso y de forma anonimizada).",
          `Si usted no desea que sus datos sean tratados para las finalidades secundarias, puede comunicarlo a ${SUPPORT_EMAIL} sin que ello afecte su acceso al servicio.`,
        ],
      },
      {
        heading: "V. Derechos ARCO y mecanismos de ejercicio",
        body: [
          "Usted tiene derecho a:",
          "• ACCESO: Conocer qué datos personales tenemos de usted y cómo los tratamos.",
          "• RECTIFICACIÓN: Corregir datos inexactos o incompletos.",
          "• CANCELACIÓN: Solicitar la eliminación de sus datos cuando no sean necesarios.",
          "• OPOSICIÓN: Oponerse al tratamiento de sus datos para finalidades secundarias.",
          "• PORTABILIDAD: Recibir sus datos en formato estructurado.",
          "• REVOCACIÓN DEL CONSENTIMIENTO: Retirar su consentimiento para tratamientos no esenciales.",
          `Puede descargar los datos de su negocio y programar la eliminación de su cuenta desde Configuración. También puede ejercer sus derechos enviando una solicitud a ${SUPPORT_EMAIL} con asunto “Derechos ARCO” indicando: nombre completo, descripción del derecho a ejercer, documentación que acredite su identidad, y el dato o tratamiento sobre el que ejerce el derecho. Responderemos en un plazo máximo de 20 días hábiles conforme a la LFPDPPP.`,
        ],
      },
      {
        heading: "VI. WhatsApp, Meta y proveedores del servicio",
        body: [
          "El negocio decide conectar su cuenta de WhatsApp y es responsable de contar con una base legítima para contactar a sus clientes y del contenido que envía. Kova trata las conversaciones por cuenta de ese negocio para prestar la función de atención autorizada. Su personal sólo accede conforme a los permisos del negocio y de la sucursal correspondientes.",
          "Cuando la cuenta sea compatible y el dueño lo autorice, la coexistencia permite conservar el número y seguir usando WhatsApp Business en el celular. Kova importa los datos comerciales autorizados para consultar conversaciones y reflejar la atención del negocio. Los contactos importados se mantienen separados del CRM y no se convierten automáticamente en clientes ni en consentimiento para enviar mensajes. El historial y los mensajes enviados desde el celular no autorizan por sí solos nuevas respuestas desde Kova.",
          "Meta y WhatsApp intervienen en la autorización de la cuenta y en el transporte y los estados de los mensajes, conforme a sus propias condiciones y avisos de privacidad. Para alojar y operar Kova utilizamos Cloudflare y Supabase como proveedores de infraestructura. El tratamiento puede realizarse fuera de México; no ofrecemos almacenamiento exclusivo en México.",
          "Los datos de WhatsApp se comparten con estos proveedores sólo en lo necesario para operar la conexión, alojar la información y proteger el servicio. No se venden ni se comparten con anunciantes para crear perfiles publicitarios.",
          "La conexión utiliza comunicaciones HTTPS, control de acceso por negocio y sucursal y credenciales cifradas en el servidor. No compartas contraseñas, códigos de autorización ni tokens por correo o en una conversación de soporte.",
        ],
      },
      {
        heading: "VII. Solicitudes de eliminación de datos de WhatsApp y Meta",
        body: [
          `Para retirar la autorización de Kova, utiliza las opciones de permisos e integraciones de tu cuenta en Meta. Pausar respuestas o retirar permisos no elimina automáticamente el historial ya guardado en Kova. Para solicitar la eliminación de datos de WhatsApp o Meta, escribe a ${SUPPORT_EMAIL} con el asunto “Eliminar datos de WhatsApp”, indica el negocio y el número o conversación correspondientes. Verificaremos tu identidad y, cuando corresponda, tu representación del negocio antes de atender la solicitud. No envíes tokens ni contraseñas.`,
          "Si eres cliente de un negocio que usa Kova, puedes dirigir tu solicitud al propio negocio o escribir al canal anterior para que podamos identificar el tratamiento correspondiente. Las solicitudes se atienden conforme a la sección de derechos de este aviso y las obligaciones de conservación aplicables. La eliminación en Kova no borra copias conservadas por el negocio, los destinatarios o Meta y WhatsApp bajo sus propias políticas.",
        ],
      },
      {
        heading: "VIII. Retención y eliminación de datos",
        body: [
          "• Mientras la cuenta permanezca activa en la plataforma.",
          "• La eliminación de la cuenta del negocio se programa con un plazo reversible de al menos 30 días, extendido si un periodo ya pagado termina después. Ese plazo no sustituye los mecanismos ni los plazos legales para ejercer derechos sobre datos personales.",
          "• Al purgar la cuenta se eliminan sus datos activos y se conserva una constancia mínima del estado y fechas de la solicitud. Los respaldos pueden conservar una copia hasta 7 días adicionales conforme a la retención vigente.",
          "• Cualquier conservación excepcional para cumplir una obligación legal o atender una reclamación requiere su propio fundamento y alcance. No se presume una retención indefinida por defecto ni un periodo fiscal uniforme para toda la información del negocio.",
          "Las conversaciones de WhatsApp, sus estados, los contactos importados y los datos de conexión forman parte de los datos del negocio sujetos a estas reglas. No se borran al cerrar una conversación ni al pausar respuestas. La exportación del negocio incluye el texto, el origen y los estados de sus mensajes y los contactos importados; excluye las credenciales de conexión y los códigos de autorización. La purga de una cuenta comprende también su historial, sus contactos importados y sus credenciales de WhatsApp, salvo la información que deba conservarse por una obligación aplicable.",
          "La eliminación en Kova no borra automáticamente las copias que el negocio, los destinatarios o los proveedores conserven conforme a sus propias obligaciones y avisos. Los datos que dejen de ser necesarios se suprimen o disocian conforme a las obligaciones aplicables.",
        ],
      },
      {
        heading: "IX. Menores de edad",
        body: [
          "Kova está dirigida exclusivamente a personas mayores de 18 años. El registro, acceso y uso de la plataforma únicamente está permitido a usuarios que cuenten con capacidad legal suficiente para contratar y utilizar los servicios ofrecidos por Kova.",
        ],
      },
      {
        heading: "X. Cambios al aviso de privacidad",
        body: [
          "Los cambios materiales a este Aviso de Privacidad se comunicarán mediante su publicación, correo electrónico o aviso al iniciar sesión, según corresponda. Si una nueva finalidad o tratamiento requiere consentimiento expreso, continuar usando el servicio no sustituye ese consentimiento. Los derechos y obligaciones legales conservan su alcance.",
        ],
      },
    ],
  },
  terms: {
    eyebrow: `Legal · Versión ${LEGAL_VERSION}`,
    title: "Términos y condiciones de uso",
    intro:
      "Estos términos explican las condiciones para usar Kova, contratar una suscripción y administrar los datos de tu negocio. Revísalos antes de crear tu cuenta o confirmar un pago. Los acuerdos particulares vigentes y los derechos que la ley te reconoce conservan su alcance.",
    lastUpdated: LEGAL_UPDATED,
    sections: [
      {
        heading: "1. Prestador, servicio y personas usuarias",
        body: [
          `Kova es un servicio de punto de venta y administración comercial ofrecido bajo el nombre comercial ${PROVIDER_TRADE_NAME}. El canal de contacto para este servicio es ${SUPPORT_EMAIL}.`,
          "El servicio funciona en el navegador de una computadora, tablet o teléfono compatible. Su instalación como aplicación web depende de las capacidades del navegador y del dispositivo.",
          "La persona propietaria administra la cuenta del negocio, sus usuarios y permisos. Si actúas por un negocio o por otra persona, debes contar con autorización para representarlos y para registrar su información.",
        ],
      },
      {
        heading: "2. Aceptación y requisitos de uso",
        body: [
          "Para contratar debes ser mayor de 18 años, tener capacidad legal y proporcionar información veraz. El registro requiere la aceptación expresa de los términos y la puesta a disposición del Aviso de privacidad y la Política de cookies.",
          "Crear una cuenta de prueba no autoriza cargos ni equivale a contratar una suscripción pagada. Los cobros recurrentes requieren una autorización expresa e informada al contratar.",
          "La persona propietaria debe informar a su equipo sobre estas condiciones y sobre las responsabilidades de cada rol. La aceptación de estos términos no sustituye el consentimiento que corresponda para otros tratamientos o servicios.",
        ],
      },
      {
        heading: "3. Cuenta y seguridad",
        body: [
          "Cada persona debe usar su propio usuario y mantener sus credenciales confidenciales. La persona propietaria elige los accesos de su equipo y debe retirarlos cuando dejen de ser necesarios.",
          `Si sospechas de un acceso no autorizado, notifícalo a ${SUPPORT_EMAIL}. Soporte no te pedirá contraseñas, códigos de acceso ni datos completos de tarjeta.`,
          "Podemos restringir accesos para atender riesgos de seguridad o usos contrarios a estas condiciones y comunicar las medidas cuando sea posible y legalmente permitido. Una restricción de acceso no equivale por sí misma a eliminar los datos del negocio ni autoriza su uso para otros fines.",
        ],
      },
      {
        heading: "4. Funciones y alcance del servicio",
        body: [
          "Kova permite registrar ventas y sus métodos de pago, administrar productos e inventario, operar turnos y consultar reportes. Las funciones adicionales, límites y condiciones disponibles para tu negocio dependen del plan contratado, los permisos y la configuración que se informe al contratar.",
          "Los pagos que tus clientes hacen en el mostrador se registran como operaciones del negocio. Kova no es una terminal bancaria ni procesa ese dinero. La terminal o el medio de cobro se contrata por separado.",
          "Registrar un pedido, una tarea o un seguimiento no cobra al cliente, paga al proveedor ni envía un mensaje por sí mismo. Las integraciones externas requieren disponibilidad, habilitación y autorización específicas. El enlace de contacto por WhatsApp no acredita una integración de WhatsApp en el POS.",
          "Los recibos de venta de Kova no son facturas ni CFDI. Puedes configurar una tasa de impuesto adicional para la venta; Kova no determina IVA o IEPS por producto ni sustituye tu proceso fiscal o contable. La oferta inicial no incluye emisión de CFDI ni una terminal bancaria integrada.",
          "La caja sin conexión requiere preparar el catálogo y abrir el turno con conexión, además de una sesión y acceso comercial vigentes. Algunas funciones necesitan internet. Conserva las ventas pendientes hasta que la aplicación confirme su sincronización; borrar el almacenamiento del navegador o perder el dispositivo puede impedir su recuperación.",
          "La impresión usa el navegador y el controlador del equipo. La compatibilidad de impresoras, lectores, cajones y otros dispositivos debe comprobarse con el modelo concreto antes de incorporarlos a tu operación.",
        ],
      },
      {
        heading: "5. Planes, prueba y cobros recurrentes",
        body: [
          "La oferta vigente para nuevas contrataciones es Esencial por $399 MXN al mes o Gestión por $699 MXN al mes, con impuestos incluidos. Antes de pagar, revisa el catálogo disponible para tu negocio, sus funciones y límites, el importe final, la periodicidad y las fechas de cobro informadas en la contratación y en Facturación.",
          "Los acuerdos Standard anteriores de $299 MXN al mes conservan las condiciones expresamente pactadas. Su importe y alcance no se sustituyen automáticamente por los de Esencial o Gestión.",
          "La prueba de una cuenta nueva dura 7 días y no requiere tarjeta. Al terminar, debes contratar un plan para conservar las funciones operativas. La prueba no se convierte en un cobro automático por el solo hecho de crear la cuenta.",
          "Las suscripciones pagadas son mensuales y tienen renovación automática hasta su cancelación. Los cargos se procesan mediante Stripe conforme al importe y periodicidad autorizados. Kova no recibe ni almacena los datos completos de la tarjeta usada para la suscripción.",
          "Cuando resulte aplicable la normativa de protección al consumidor, tienes derecho al aviso de renovación automática con al menos cinco días naturales de anticipación y a cancelar sin penalización mediante un mecanismo accesible. Estos términos no eliminan esos derechos ni sustituyen el consentimiento expreso requerido para un cobro recurrente.",
        ],
      },
      {
        heading: "6. Confirmación de pago y acceso",
        body: [
          "El acceso pagado se confirma a partir del estado verificado del pago y la suscripción. Volver de la página de pago o ver un recibo de un periodo anterior no acredita por sí solo que la suscripción siga vigente.",
          "Si un pago falla, las funciones operativas pueden quedar restringidas. Cuando existe un periodo de gracia verificado, dura como máximo 48 horas desde el primer intento fallido. Al terminar, debes recuperar el pago de la suscripción existente desde Facturación.",
          "La recuperación de facturación, la exportación de datos y la solicitud de eliminación de la cuenta permanecen disponibles para la persona propietaria autenticada, aunque falte acceso comercial por pago. La restricción por falta de pago no elimina automáticamente la cuenta ni sus registros.",
          `Si el pago o la renovación aparecen pendientes de verificación, consulta el estado en Facturación o escribe a ${SUPPORT_EMAIL} antes de repetir el pago.`,
        ],
      },
      {
        heading: "7. Cancelación de renovación y revisión de cargos",
        body: [
          "Puedes cancelar la renovación desde Facturación mediante las opciones de cancelación o el Portal de Stripe disponible para tu cuenta. No hay plazo forzoso ni penalización por cancelar. La confirmación muestra el estado y, cuando corresponda, la fecha hasta la que se conserva el periodo pagado verificado.",
          "Cancelar la renovación no elimina la cuenta ni constituye una solicitud de borrar sus datos. Puedes exportar la información del negocio por separado y conservar el acceso correspondiente al periodo ya pagado y verificado.",
          `La cancelación no genera por sí sola un reembolso automático. Si detectas un cargo no autorizado, duplicado o incorrecto, o necesitas solicitar una devolución, escribe a ${SUPPORT_EMAIL}. La solicitud se atiende conforme a las circunstancias, los acuerdos aplicables y tus derechos legales; esta cláusula no establece una renuncia a reembolsos o compensaciones que procedan.`,
        ],
      },
      {
        heading: "8. Contenido del negocio y propiedad intelectual",
        body: [
          "Conservas los derechos que te correspondan sobre los datos, imágenes y demás contenido que registras. Debes contar con los derechos y autorizaciones necesarios para usarlos, incluidos los datos personales de clientes y empleados.",
          "Autorizas únicamente el almacenamiento, procesamiento, presentación y respaldo de ese contenido necesarios para prestar y proteger el servicio. Los proveedores que intervengan quedan sujetos a los alcances y condiciones descritos en el Aviso de privacidad. Este permiso no autoriza vender tus datos ni usar tus imágenes para publicidad sin la autorización correspondiente.",
          "Los derechos sobre el software, diseño y marca de Kova corresponden a sus titulares o licenciantes. Los componentes de terceros conservan sus propias licencias. La suscripción concede acceso al servicio y no transfiere la propiedad del software.",
        ],
      },
      {
        heading: "9. Uso permitido y disponibilidad",
        body: [
          "Debes usar el servicio para actividades lícitas. Está prohibido intentar acceder a otros negocios, eludir controles de seguridad o permisos, introducir software malicioso, sobrecargar deliberadamente el servicio, infringir derechos de terceros o tratar datos sin las autorizaciones necesarias.",
          "La disponibilidad puede depender de conectividad, dispositivos, mantenimiento y proveedores externos. Atendemos los incidentes conforme al alcance contratado y a las obligaciones aplicables; la referencia a terceros o a fallas de red no constituye una exoneración general de responsabilidad.",
          "Los mantenimientos programados que impliquen interrupciones se comunicarán con al menos 24 horas de anticipación, salvo emergencias técnicas. Si un incidente impide operar a tu negocio, te lo comunicaremos.",
        ],
      },
      {
        heading: "10. Exportación, eliminación y conservación",
        body: [
          "La persona propietaria puede descargar una exportación del negocio desde Configuración, con los archivos y metadatos disponibles para su cuenta. Se excluyen credenciales, sesiones e información interna de seguridad y operación. La descarga requiere conexión y autenticación.",
          "La eliminación del negocio es una acción distinta de cancelar la renovación. Se solicita desde Configuración, confirmando la contraseña actual y el nombre del negocio. Se programa con un plazo reversible de al menos 30 días, que se extiende si el periodo ya pagado termina después.",
          "Puedes cancelar la solicitud de eliminación durante ese plazo. Cancelar esa solicitud no equivale a reactivar la renovación de una suscripción que ya se hubiera cancelado; revisa su estado en Facturación.",
          "La purga elimina los datos activos del negocio y conserva una constancia mínima del estado y fechas de la solicitud, sin conservar su información operativa en esa constancia. Los accesos que correspondan a otros negocios se administran por separado.",
          "Los respaldos diarios pueden conservar una copia hasta 7 días adicionales después de la purga, conforme a la retención vigente. Las obligaciones legales de conservación requieren su propio fundamento y tratamiento; no se presume una retención indefinida por defecto. La eliminación en Kova no elimina automáticamente información conservada por terceros conforme a sus propias obligaciones y avisos.",
          `La exportación o eliminación de toda la cuenta no sustituye las solicitudes sobre datos personales. Puedes ejercer tus derechos o pedir asistencia en ${SUPPORT_EMAIL} conforme al Aviso de privacidad.`,
        ],
      },
      {
        heading: "11. Soporte y comunicación",
        body: [
          `El canal de soporte es ${SUPPORT_EMAIL}.`,
          "El horario de atención es de lunes a viernes, de 9:00 a 19:00, hora de Ciudad de México. Los incidentes que impiden operar tienen prioridad.",
          "Los reportes de errores, acceso indebido o contenido contrario a estas condiciones se reciben por ese canal. Al reportar un problema, comparte sólo el contexto necesario y evita datos sensibles o información de terceros que no sea indispensable.",
        ],
      },
      {
        heading: "12. Acuerdos particulares y derechos",
        body: [
          "Estos términos se complementan con el Aviso de privacidad, la Política de cookies y las condiciones particulares expresamente acordadas para el negocio. No sustituyen por sí solos las condiciones vigentes de acuerdos Standard anteriores ni modifican retroactivamente periodos ya pagados.",
          "Si una disposición resulta inválida o inaplicable, las demás conservan su alcance en lo que permita la ley. La falta de ejercicio de un derecho no implica por sí sola su renuncia.",
          "Las limitaciones descritas no eliminan los derechos irrenunciables que correspondan en materia de consumo, privacidad, datos personales u otras normas obligatorias. No se exige renunciar a ellos para utilizar Kova.",
        ],
      },
      {
        heading: "13. Ley aplicable y solución de controversias",
        body: [
          `Para aclaraciones o controversias puedes contactar primero a ${SUPPORT_EMAIL}, sin que ello limite tu acceso a las autoridades o medios de reclamación que te correspondan.`,
          "La relación se rige por las leyes aplicables de los Estados Unidos Mexicanos. La competencia de autoridades y tribunales se determina conforme a las reglas legales que correspondan; estos términos no imponen una renuncia a derechos o medios de defensa irrenunciables.",
        ],
      },
      {
        heading: "14. Cambios a estas condiciones",
        body: [
          "La fecha de actualización identifica esta versión del documento. Los cambios materiales aplicables a acuerdos vigentes se notificarán con al menos 15 días de anticipación y no se aplicarán retroactivamente a periodos ya pagados.",
          "El uso posterior del servicio no sustituye un consentimiento expreso cuando éste sea exigible, en especial para cobros recurrentes. Si no aceptas un cambio, puedes cancelar la renovación y exportar tus datos; no se exige eliminar la cuenta como única alternativa. Los derechos legales y acuerdos particulares vigentes conservan su protección.",
        ],
      },
    ],
  },
  security: {
    eyebrow: "Seguridad",
    title: "Cómo protegemos tu negocio",
    intro:
      "Kova guarda la operación de tu negocio: ventas, inventario, turnos y datos de tus clientes. Así cuidamos esa información y esto puedes esperar de nosotros.",
    lastUpdated: LEGAL_UPDATED,
    cards: [
      {
        icon: "separate",
        title: "Tu información, separada",
        body: "Cada negocio sólo ve sus propios datos. Kova comprueba tu sesión en cada consulta y la base de datos aplica la misma separación como segunda barrera.",
      },
      {
        icon: "passwords",
        title: "Contraseñas protegidas",
        body: "Guardamos las contraseñas de forma irreversible: nadie en Kova puede leerlas. Soporte nunca te pedirá tu contraseña ni códigos de acceso.",
      },
      {
        icon: "backups",
        title: "Respaldos diarios",
        body: "Cada día se respalda la base de datos y la copia se conserva 7 días en un almacenamiento separado.",
      },
      {
        icon: "payments",
        title: "Pagos con Stripe",
        body: "Tu suscripción la cobra Stripe. Kova nunca recibe ni guarda los datos de tu tarjeta, y el dinero que cobras en tu mostrador no pasa por Kova.",
      },
      {
        icon: "offline",
        title: "Caja sin internet",
        body: "Si se cae la señal, la caja preparada sigue cobrando y sube las ventas al volver la conexión, sin duplicarlas.",
      },
      {
        icon: "export",
        title: "Exporta cuando quieras",
        body: "Quien es dueño de la cuenta puede descargar una copia de los datos del negocio desde Configuración, también si cancela la suscripción.",
      },
    ],
    sections: [
      {
        heading: "Lo que esperamos de ti",
        body: [
          "Usa contraseñas largas (12 caracteres o más) y que no uses en otro servicio. Si compartes acceso con tu equipo, dale a cada persona su propio usuario en Configuración → Empleados con el rol mínimo necesario.",
          "Cierra sesión al terminar el turno en equipos compartidos. La sesión vence sola, pero cerrarla es más rápido.",
          "Para que la caja cobre sin internet, prepara el catálogo y abre el turno con conexión, y no borres los datos del navegador mientras haya ventas pendientes de sincronizar.",
        ],
      },
      {
        heading: "Soporte e incidentes",
        body: [
          `Escríbenos a ${SUPPORT_EMAIL}. Atendemos de lunes a viernes, de 9:00 a 19:00, hora de Ciudad de México. Los incidentes que impiden operar tienen prioridad.`,
          "Los mantenimientos programados que impliquen interrupciones se avisan con al menos 24 horas de anticipación, salvo emergencias técnicas. Si un incidente afecta tu operación, te lo comunicaremos.",
          `Si notas un comportamiento extraño en tu cuenta o descubres una vulnerabilidad, escríbenos con el asunto “Seguridad Kova” antes de divulgarla. Coordinaremos la corrección y te reconoceremos el reporte.`,
        ],
      },
    ],
    details: {
      summary: "Detalle técnico",
      sections: [
        {
          heading: "Separación entre negocios",
          body: [
            "La API valida la sesión y fija el negocio activo antes de consultar datos. PostgreSQL aplica Row-Level Security (RLS) a las tablas con datos de cada negocio.",
            "El backend de producción se conecta con un rol sin privilegios para evadir RLS; si esa condición no se cumple, el servicio no arranca.",
          ],
        },
        {
          heading: "Sesiones y contraseñas",
          body: [
            "La sesión usa cookies HttpOnly, así que el JavaScript de la página no puede leer las credenciales. En producción se envían sólo por HTTPS y con una política SameSite; no guardamos credenciales en localStorage.",
            "Las peticiones que cambian información requieren una comprobación CSRF adicional. Los webhooks de Stripe se validan con la firma del proveedor.",
            "Las contraseñas se almacenan con hash bcrypt, nunca en texto plano.",
          ],
        },
        {
          heading: "Respaldos",
          body: [
            "Un proceso programado crea cada día un respaldo lógico de la base de datos y lo conserva 7 días en almacenamiento separado. Cada ejecución verifica que el archivo se haya subido; una falla queda visible en el sistema de automatización.",
            "Las pruebas con respaldos reales verificaron la restauración lógica, la integridad de los datos y el acceso a una copia aislada.",
          ],
        },
        {
          heading: "Monitoreo",
          body: [
            "Un servicio externo consulta cada 5 minutos el sitio, la API y la conexión de la API con la base de datos, y alerta al equipo después de confirmar una falla.",
          ],
        },
        {
          heading: "Pagos",
          body: [
            "Los cobros a tus clientes (efectivo, transferencia o tarjeta en tu propia terminal) se registran en Kova, pero el dinero no pasa por Kova. La suscripción se cobra en Stripe, que tokeniza la tarjeta; Kova no recibe sus datos completos.",
          ],
        },
      ],
    },
  },
  cookies: {
    eyebrow: `Legal · Versión ${LEGAL_VERSION}`,
    title: "Política de cookies y almacenamiento del navegador",
    intro:
      "Kova usa cookies y el almacenamiento de tu navegador para mantener tu sesión, proteger tu cuenta, recordar preferencias, permitir la caja sin internet y medir de forma propia el uso del sitio. No usamos cookies de publicidad ni herramientas de análisis de terceros.",
    lastUpdated: LEGAL_UPDATED,
    sections: [
      {
        heading: "Qué son las cookies",
        body: [
          "Las cookies son pequeños archivos que un sitio guarda en tu navegador. Además de cookies, Kova usa el almacenamiento local y de sesión del navegador y una base de datos local para funcionar sin conexión.",
        ],
      },
      {
        heading: "Qué guardamos",
        body: ["Esto es lo que Kova guarda hoy en tu navegador:"],
        table: {
          caption: "Cookies y datos que Kova guarda en tu navegador",
          columns: ["Qué", "Tipo", "Para qué", "Duración"],
          rows: [
            ["Sesión (access_token)", "Cookie necesaria", "Mantener tu sesión iniciada.", "15 minutos"],
            ["Renovación de sesión (refresh_token)", "Cookie necesaria", "Renovar la sesión sin volver a escribir tu contraseña.", "30 días"],
            ["Protección de cambios (csrf_token)", "Cookie necesaria", "Comprobar que los cambios salen de Kova y no de otro sitio.", "30 días"],
            ["Dispositivo de caja (kova_pos_device)", "Cookie necesaria", "Recordar el equipo donde activaste el cambio rápido de cajero con PIN.", "1 año"],
            ["Tarjeta de lealtad (kova_member_…)", "Cookie necesaria", "Reconocer la tarjeta digital de un cliente en el menú del negocio.", "Hasta que vence la tarjeta"],
            ["Caja sin internet", "Base de datos local", "Guardar el catálogo preparado y las ventas pendientes de sincronizar.", "Hasta sincronizar o borrar los datos del navegador"],
            ["Preferencias", "Almacenamiento local y de sesión", "Recordar ajustes como la sucursal activa, el menú lateral, el ancho del recibo, los avisos cerrados y los recorridos ya vistos.", "Hasta borrar los datos del navegador o cerrar la pestaña"],
            ["Funcionamiento de la app", "Almacenamiento local y de sesión", "Cerrar la sesión en todas las pestañas a la vez, recuperarse después de una actualización y recordar la tarjeta de lealtad abierta en el menú.", "Hasta borrar los datos del navegador o cerrar la pestaña"],
            ["Medición propia (kova:funnel-…)", "Almacenamiento local y de sesión", "Un identificador aleatorio y el origen de la visita para saber cuántas personas visitan, se registran y empiezan a usar Kova. No incluye nombre, correo ni montos.", "Hasta borrar los datos del navegador"],
            ["Pruebas de diseño (kova:experiment…)", "Almacenamiento local y de sesión", "Mostrar la misma versión de la página durante una prueba de diseño.", "Hasta borrar los datos del navegador"],
          ],
        },
      },
      {
        heading: "Servicios de terceros",
        body: [
          "Al pagar o administrar tu suscripción entras a páginas de Stripe, que usa sus propias cookies conforme a su política de privacidad. Kova no carga herramientas de publicidad ni de análisis de terceros en sus páginas.",
        ],
      },
      {
        heading: "Cómo controlarlas",
        body: [
          "Puedes bloquear o borrar cookies y datos del sitio desde la configuración de tu navegador. Si borras las cookies necesarias tendrás que iniciar sesión de nuevo, y si borras los datos del sitio con ventas pendientes de sincronizar podrías perderlas.",
          "Si en el futuro usamos cookies que no sean necesarias para prestar el servicio, actualizaremos esta política y pediremos tu consentimiento cuando la ley lo requiera.",
        ],
      },
      {
        heading: "Cambios a esta política",
        body: [
          "La fecha de actualización identifica esta versión. Publicaremos aquí cualquier cambio en lo que guardamos.",
        ],
      },
      {
        heading: "Contacto",
        body: [
          `Para dudas sobre cookies y almacenamiento del navegador, escríbenos a ${SUPPORT_EMAIL}.`,
        ],
      },
    ],
  },
};

const headingStyle: CSSProperties = {
  fontSize: 18,
  fontWeight: 600,
  letterSpacing: "-0.3px",
  color: "var(--kova-ink)",
};

const paragraphStyle: CSSProperties = {
  fontSize: 15,
  lineHeight: 1.6,
  color: "var(--kova-muted)",
  marginTop: 12,
};

const cellStyle: CSSProperties = {
  padding: "10px 12px",
  textAlign: "left",
  verticalAlign: "top",
  borderBottom: "0.5px solid var(--kova-border)",
};

// En teléfono cada fila se lee como una tarjeta: encabezado arriba y cada dato
// con su etiqueta, sin desplazamiento horizontal.
const LEGAL_TABLE_STYLES = `
@media (max-width: 640px) {
  .legal-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .legal-table tr { display: block; padding: 12px 0; border-bottom: 0.5px solid var(--kova-border); }
  .legal-table th, .legal-table td { display: block; padding: 2px 0 !important; border: 0 !important; }
  .legal-table td::before { content: attr(data-label) ": "; color: var(--kova-ink); font-weight: 500; }
}
`;

function LegalSection({ section, level = 2 }: { section: SectionContent; level?: 2 | 3 }) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section>
      <Heading style={level === 2 ? headingStyle : { ...headingStyle, fontSize: 16 }}>
        {section.heading}
      </Heading>
      {section.body.map((paragraph, idx) => (
        <p key={idx} style={paragraphStyle}>
          {paragraph}
        </p>
      ))}
      {section.table ? (
        <div style={{ marginTop: 16 }}>
          <style dangerouslySetInnerHTML={{ __html: LEGAL_TABLE_STYLES }} />
          <table
            className="legal-table"
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: 14,
              lineHeight: 1.5,
              color: "var(--kova-muted)",
            }}
          >
            <caption style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
              {section.table.caption}
            </caption>
            <thead>
              <tr>
                {section.table.columns.map((column) => (
                  <th key={column} scope="col" style={{ ...cellStyle, color: "var(--kova-ink)", fontWeight: 600 }}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {section.table.rows.map((row) => (
                <tr key={row[0]}>
                  {row.map((cell, idx) =>
                    idx === 0 ? (
                      <th key={idx} scope="row" style={{ ...cellStyle, color: "var(--kova-ink)", fontWeight: 500 }}>
                        {cell}
                      </th>
                    ) : (
                      <td key={idx} style={cellStyle} data-label={section.table?.columns[idx]}>
                        {cell}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

export default function LegalPage({ variant }: LegalPageProps) {
  const data = content[variant];

  // Match body bg to legal-page bg so wide viewports don't show a seam.
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prevHtml = html.style.background;
    const prevBody = body.style.background;
    const legalBg = "#FBFBFD";
    html.style.background = legalBg;
    body.style.background = legalBg;
    return () => {
      html.style.background = prevHtml;
      body.style.background = prevBody;
    };
  }, []);

  return (
    <main
      style={{
        minHeight: "100vh",
        background: "var(--kova-paper, #FBFBFD)",
        color: "var(--kova-ink)",
        fontFamily: "'Inter Variable', 'Inter', ui-sans-serif, system-ui, sans-serif",
      }}
    >
      <header
        style={{
          padding: "24px 32px",
          borderBottom: "0.5px solid var(--kova-border)",
        }}
      >
        <Link to="/" style={{ display: "inline-flex", color: "var(--kova-ink)" }} aria-label="Kova, ir al inicio">
          <Logo size={24} circuitColor="currentColor" wordmarkColor="currentColor" coreColor="var(--kova-blue)" />
        </Link>
      </header>

      <article
        style={{
          maxWidth: 720,
          margin: "0 auto",
          padding: "64px 24px 96px",
        }}
      >
        <p
          style={{
            fontSize: 12,
            fontWeight: 500,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: "var(--kova-tertiary)",
          }}
        >
          {data.eyebrow}
        </p>
        <h1
          style={{
            fontSize: 36,
            fontWeight: 600,
            letterSpacing: "-0.8px",
            marginTop: 8,
            lineHeight: 1.15,
          }}
        >
          {data.title}
        </h1>
        <p style={{ fontSize: 13, color: "var(--kova-tertiary)", marginTop: 8 }}>
          Última actualización: {data.lastUpdated}
        </p>
        <p style={{ fontSize: 16, lineHeight: 1.6, color: "var(--kova-muted)", marginTop: 24 }}>
          {data.intro}
        </p>

        {data.cards ? (
          <ul
            aria-label="Resumen"
            style={{
              listStyle: "none",
              padding: 0,
              margin: "40px 0 0",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))",
              gap: 12,
            }}
          >
            {data.cards.map((card) => {
              const Icon = CARD_ICONS[card.icon];
              return (
                <li
                  key={card.title}
                  style={{
                    padding: 20,
                    borderRadius: 14,
                    background: "#FFFFFF",
                    border: "0.5px solid var(--kova-border)",
                  }}
                >
                  <Icon aria-hidden="true" size={22} strokeWidth={1.6} color="var(--kova-blue)" />
                  <h2 style={{ ...headingStyle, fontSize: 16, marginTop: 12 }}>{card.title}</h2>
                  <p style={{ ...paragraphStyle, fontSize: 14, marginTop: 6 }}>{card.body}</p>
                </li>
              );
            })}
          </ul>
        ) : null}

        <div style={{ marginTop: 48, display: "flex", flexDirection: "column", gap: 32 }}>
          {data.sections.map((section) => (
            <LegalSection key={section.heading} section={section} />
          ))}
        </div>

        {data.details ? (
          <details
            style={{
              marginTop: 40,
              paddingTop: 24,
              borderTop: "0.5px solid var(--kova-border)",
            }}
          >
            <summary style={{ ...headingStyle, cursor: "pointer" }}>{data.details.summary}</summary>
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 24 }}>
              {data.details.sections.map((section) => (
                <LegalSection key={section.heading} section={section} level={3} />
              ))}
            </div>
          </details>
        ) : null}

        <footer
          style={{
            marginTop: 64,
            paddingTop: 24,
            borderTop: "0.5px solid var(--kova-border)",
            display: "flex",
            gap: 16,
            fontSize: 13,
            flexWrap: "wrap",
          }}
        >
          <Link to="/privacy" style={{ color: "var(--kova-muted)" }}>
            Aviso de privacidad
          </Link>
          <Link to="/terms" style={{ color: "var(--kova-muted)" }}>
            Términos y condiciones
          </Link>
          <Link to="/seguridad" style={{ color: "var(--kova-muted)" }}>
            Seguridad
          </Link>
          <Link to="/cookies" style={{ color: "var(--kova-muted)" }}>
            Cookies
          </Link>
          <Link to="/" style={{ color: "var(--kova-muted)", marginLeft: "auto" }}>
            ← Volver al inicio
          </Link>
        </footer>
      </article>
    </main>
  );
}
