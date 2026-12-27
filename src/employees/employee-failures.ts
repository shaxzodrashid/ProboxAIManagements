import type { Language } from "./employee-chat";

// Permanent messages and model context may describe only known outcomes.
// EmployeeWork.result can also contain draft text, private evidence or prompts.
const attention = {
  pdf: {
    en: "PDF export is unavailable. I can prepare a text or Markdown report instead.",
    ru: "Экспорт в PDF недоступен. Могу подготовить отчёт в формате TXT или Markdown.",
    uz: "PDF yaratish hozir ishlamayapti. Hisobotni TXT yoki Markdown formatida tayyorlashim mumkin.",
  },
  model: {
    en: "I can’t use the selected model. Check its access in Settings → Agents.",
    ru: "Выбранная модель недоступна. Проверьте доступ в настройках агента.",
    uz: "Tanlangan model ishlamayapti. Sozlamalardagi agent bo‘limida ruxsatni tekshiring.",
  },
  sessionSettings: {
    en: "The selected Session settings are no longer available. Send a new request so I can choose again.",
    ru: "Выбранные настройки сеанса больше недоступны. Отправьте новый запрос, чтобы я мог выбрать другие.",
    uz: "Tanlangan seans sozlamalari endi mavjud emas. Qayta tanlashim uchun yangi so‘rov yuboring.",
  },
  sessionLocked: {
    en: "That Session has already started. To change its model or thinking effort, request a new Session.",
    ru: "Сеанс уже запущен. Чтобы изменить модель или уровень рассуждения, запросите новый сеанс.",
    uz: "Seans allaqachon boshlangan. Model yoki fikrlash darajasini o‘zgartirish uchun yangi seans so‘rang.",
  },
  sessionChoice: {
    en: "Which Session should use the new settings? Select one workstream to revise.",
    ru: "Для какого сеанса изменить настройки? Выберите одно направление работы.",
    uz: "Qaysi seans sozlamalari o‘zgartirilsin? Bitta ish yo‘nalishini tanlang.",
  },
  executor: {
    en: "The specialist worker is unavailable.",
    ru: "Исполнитель сеанса недоступен.",
    uz: "Seans ijrochisi mavjud emas.",
  },
  rights: {
    en: "I don’t have permission for this step. Check the delegated actions and project access before revising the brief.",
    ru: "У меня нет прав на этот шаг. Проверьте доступ к проекту и разрешённые действия перед уточнением задания.",
    uz: "Bu qadam uchun ruxsatim yo‘q. Topshiriqni yangilashdan oldin loyiha va agent ruxsatlarini tekshiring.",
  },
  source: {
    en: "A source changed or is no longer available. I stopped this step to protect newer work. Please confirm which version to use.",
    ru: "Источник изменился или недоступен. Я остановил этот шаг, чтобы сохранить новые правки. Уточните, какую версию использовать.",
    uz: "Manba o‘zgardi yoki undan foydalanib bo‘lmaydi. Yangi tahrirlarni saqlash uchun bu qadamni to‘xtatdim. Qaysi versiyani ishlatay?",
  },
  stop: {
    en: "I couldn’t confirm that the specialist Session stopped. Check the linked Session before starting another attempt.",
    uz: "Mutaxassis seansi to‘xtaganini tasdiqlay olmadim. Qayta urinishdan oldin bog‘langan seansni tekshiring.",
    ru: "Не удалось подтвердить остановку сеанса специалиста. Проверьте связанный сеанс перед новой попыткой.",
  },
  verification: {
    en: "I couldn’t verify the specialist’s result. Check the linked Session before retrying so we don’t repeat work.",
    ru: "Не удалось проверить результат. Перед повторным запуском проверьте связанный сеанс, чтобы не продублировать работу.",
    uz: "Natijani tekshirib bo‘lmadi. Ish takrorlanmasligi uchun qayta boshlashdan oldin bog‘langan seansni tekshiring.",
  },
  ownerDeclined: {
    en: "You declined this action. I left it undone.",
    uz: "Bu amalni rad etdingiz. Uni bajarmadim.",
    ru: "Вы отклонили действие. Я его не выполнил.",
  },
  missingOutput: {
    en: "The specialist finished without a verified output file. Please check the linked Session before trying again.",
    uz: "Mutaxassis ishni tugatdi, lekin natija fayli tasdiqlanmadi. Qayta urinishdan oldin bog‘langan seansni tekshiring.",
    ru: "Специалист завершил работу, но итоговый файл не подтверждён. Перед повторной попыткой проверьте связанный сеанс.",
  },
  declined: {
    en: "The automatic reviewer declined this action. You can see why in Work and evidence.",
    ru: "Автоматическая проверка отклонила действие. Причина указана в разделе «Работа и результаты».",
    uz: "Avtomatik tekshiruvchi amalni rad etdi. Sababini «Ish va dalillar» bo‘limida ko‘rishingiz mumkin.",
  },
  output: {
    en: "I couldn’t produce the requested deliverable with the available actions. Check the delegated tools or revise the request.",
    ru: "Доступных действий не хватило для получения результата. Проверьте разрешённые инструменты или уточните задание.",
    uz: "Mavjud amallar bilan so‘ralgan natijani tayyorlay olmadim. Ruxsat etilgan vositalarni tekshiring yoki topshiriqni aniqlashtiring.",
  },
  repeated: {
    en: "I stopped during planning because I kept repeating earlier steps.",
    ru: "Я остановился на этапе планирования, потому что повторял прежние шаги без результата.",
    uz: "Rejalashtirishda avvalgi qadamlarni natijasiz takrorlaganim uchun to‘xtadim.",
  },
  calendar: {
    en: "I couldn’t schedule this. Send a new request with a future time and timezone, without attachments.",
    ru: "Не удалось запланировать задание. Укажите будущее время и часовой пояс в новом сообщении без вложений.",
    uz: "Ishni rejalashtira olmadim. Faylsiz yangi xabarda kelgusi vaqt va vaqt mintaqasini ko‘rsating.",
  },
  storage: {
    en: "The private file space is full. Remove unneeded attachments before retrying.",
    ru: "Место для личных файлов закончилось. Удалите ненужные вложения и повторите попытку.",
    uz: "Shaxsiy fayllar uchun joy qolmadi. Keraksiz fayllarni o‘chirib qayta urinib ko‘ring.",
  },
  refused: {
    en: "The model declined this request. Please revise it before trying again.",
    uz: "Model so‘rovni rad etdi. Qayta urinishdan oldin so‘rovni o‘zgartiring.",
    ru: "Модель отклонила запрос. Измените его перед повторной попыткой.",
  },
  invalid: {
    en: "The model didn’t return a usable result.",
    uz: "Modeldan yaroqli natija olinmadi.",
    ru: "Модель не вернула пригодный результат.",
  },
  truncated: {
    en: "The model’s response exceeded the limit and was incomplete.",
    uz: "Model javobi chegaradan oshdi va to‘liq kelmadi.",
    ru: "Ответ модели превысил лимит и оказался неполным.",
  },
  rate: {
    en: "The provider temporarily limited requests.",
    uz: "Provayder so‘rovlarni vaqtincha chekladi.",
    ru: "Провайдер временно ограничил запросы.",
  },
  outage: {
    en: "The model is temporarily unavailable.",
    uz: "Model vaqtincha ishlamayapti.",
    ru: "Модель временно недоступна.",
  },
  rejected: {
    en: "The model provider rejected the request. Check the selected model and its settings.",
    uz: "Provayder so‘rovni qabul qilmadi. Tanlangan model va sozlamalarini tekshiring.",
    ru: "Провайдер отклонил запрос. Проверьте выбранную модель и её настройки.",
  },
  budget: {
    en: "I reached the model call limit for this assignment. Check the limit before resuming.",
    uz: "Bu topshiriq uchun model so‘rovlari chegarasiga yetdim. Davom etishdan oldin limitni tekshiring.",
    ru: "Исчерпан лимит вызовов модели для задания. Проверьте лимит перед продолжением.",
  },
  daily: {
    en: "I reached the daily model call limit.",
    uz: "Kunlik model so‘rovlari chegarasiga yetdim.",
    ru: "Исчерпан дневной лимит вызовов модели.",
  },
  dependency: {
    en: "A required service is unavailable.",
    uz: "Kerakli xizmat ishlamayapti.",
    ru: "Нужный сервис недоступен.",
  },
  board: {
    en: "I couldn’t check the task board. Check my access to the project and board.",
    uz: "Vazifalar doskasini tekshira olmadim. Loyiha va doskaga ruxsatimni tekshiring.",
    ru: "Не удалось проверить доску задач. Проверьте мой доступ к проекту и доске.",
  },
  mandate: {
    en: "My instructions changed. Please revise the assignment under the new settings.",
    uz: "Ko‘rsatmalarim o‘zgardi. Yangi sozlamalarga moslab topshiriqni yangilang.",
    ru: "Мои инструкции изменились. Обновите задание с учётом новых настроек.",
  },
  browser: {
    en: "I couldn’t open the page. Check that the link works without signing in.",
    uz: "Sahifani ocha olmadim. Havola tizimga kirmasdan ochilishini tekshiring.",
    ru: "Не удалось открыть страницу. Проверьте, доступна ли ссылка без авторизации.",
  },
  link: {
    en: "Please send the exact public page or design link for this step.",
    uz: "Bu qadam uchun ochiq sahifa yoki dizaynning aniq havolasini yuboring.",
    ru: "Пришлите точную ссылку на общедоступную страницу или макет для этого шага.",
  },
  attachment: {
    en: "The model couldn’t read the attached file in its original format.",
    uz: "Model biriktirilgan faylni asl formatida o‘qiy olmadi.",
    ru: "Модель не смогла прочесть вложение в исходном формате.",
  },
  unknown: {
    en: "I couldn’t finish this step. I don’t have a confirmed cause. Please check Work and evidence before retrying.",
    uz: "Bu qadamni yakunlay olmadim. Sababi aniq emas. Qayta urinishdan oldin «Ish va dalillar» bo‘limini tekshiring.",
    ru: "Не удалось завершить шаг. Причина не подтверждена. Перед повтором проверьте раздел «Работа и результаты».",
  },
};
const reasons: Record<string, keyof typeof attention> = {
  MODEL_UNCONFIGURED: "model",
  MODEL_REQUEST_REJECTED: "rejected",
  MODEL_AUTH_FAILED: "model",
  MODEL_REFUSED: "refused",
  MODEL_UNAVAILABLE: "outage",
  MODEL_RATE_LIMITED: "rate",
  MODEL_RESPONSE_INVALID: "invalid",
  MODEL_PLAN_INVALID: "invalid",
  MODEL_JSON_INVALID: "invalid",
  MODEL_OUTPUT_TOO_LONG: "truncated",
  MODEL_OUTPUT_TRUNCATED: "truncated",
  CALL_BUDGET_EXHAUSTED: "budget",
  DAILY_BUDGET_EXHAUSTED: "daily",
  EMPLOYEE_EXECUTOR_UNAVAILABLE: "executor",
  SESSION_SELECTION_UNAVAILABLE: "sessionSettings",
  SESSION_SELECTION_LOCKED: "sessionLocked",
  SESSION_SELECTION_AMBIGUOUS: "sessionChoice",
  AUTHORITY_CHANGED: "rights",
  CAPABILITY_NOT_DELEGATED: "rights",
  MANDATE_CHANGED: "mandate",
  SOURCE_CHANGED: "source",
  SOURCE_UNAVAILABLE: "source",
  DEPENDENCY_CHANGED: "source",
  DEPENDENCY_UNAVAILABLE: "dependency",
  SESSION_ASSIGNMENT_CHANGED: "source",
  SESSION_STOP_UNCONFIRMED: "stop",
  SESSION_NEEDS_VERIFICATION: "verification",
  SESSION_OUTPUT_MISSING: "missingOutput",
  VERIFY_SESSION_CHECKPOINT: "verification",
  PRIOR_EFFECT_REQUIRES_RECONCILIATION: "verification",
  AUTO_DENIED: "declined",
  OWNER_DECLINED: "ownerDeclined",
  DELIVERABLE_NOT_PLANNED: "output",
  REPEATED_PLAN: "repeated",
  INVALID_DOCUMENT: "output",
  PDF_UNAVAILABLE: "pdf",
  ATTACHMENT_STORAGE_FULL: "storage",
  ATTACHMENT_INPUT_REJECTED: "attachment",
  SCHEDULE_EXPIRED: "calendar",
  SCHEDULE_REQUIRES_OWNER: "calendar",
  TASK_BOARD_UNAVAILABLE: "board",
  TASK_CHECK_UNAVAILABLE: "board",
  TASK_TARGET_CHANGED: "source",
  BROWSER_UNAVAILABLE: "browser",
  BROWSER_PAGE_UNAVAILABLE: "browser",
  OWNER_BROWSER_LINK_REQUIRED: "link",
  OWNER_DESIGN_LINK_REQUIRED: "link",
};

export function failureCode(result: string | null) {
  return result && Object.hasOwn(reasons, result) ? result : null;
}

export function stepFailure(step: {
  decision: string | null;
  result: string | null;
}) {
  if (step.decision === "auto_denied") return "AUTO_DENIED";
  if (step.decision === "deny") return "OWNER_DECLINED";
  return failureCode(step.result);
}

export function failureText(result: string | null, language: Language) {
  const code = failureCode(result);
  return attention[code ? reasons[code]! : "unknown"][language];
}

export function planningFacts(
  steps: { kind: string; state: string; artifactId: string | null }[],
) {
  return {
    searchesCompleted: steps.filter(
      (s) => s.kind === "search" && s.state === "done",
    ).length,
    questionsAnswered: steps.filter(
      (s) => s.kind === "question" && s.state === "done",
    ).length,
    sessionsCreated: steps.filter((s) => s.kind === "session" && s.artifactId)
      .length,
    sessionsPlanned: steps.filter((s) => s.kind === "session").length,
  };
}

export function planningText(
  facts: ReturnType<typeof planningFacts>,
  language: Language,
) {
  const n = facts.searchesCompleted;
  const answered = facts.questionsAnswered > 0;
  const noSession = !facts.sessionsPlanned && !facts.sessionsCreated;
  if (language === "en") {
    const searches = n
      ? "I ran " + n + (n === 1 ? " search" : " searches")
      : "";
    const answer = answered
      ? (n ? " and " : "I ") + "received your clarification"
      : "";
    const work = searches + answer;
    return [
      work +
        (noSession
          ? (work ? ", but I" : "I") + " hadn’t started a specialist Session."
          : work
            ? "."
            : ""),
      "Reply to the original task with a change so I can try again.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  return [
    n
      ? {
          uz: n + " marta qidirdim.",
          ru: "Число выполненных поисков — " + n + ".",
        }[language]
      : "",
    answered
      ? { uz: "Javobingizni oldim.", ru: "Я получил ваше уточнение." }[language]
      : "",
    noSession
      ? {
          uz: "Mutaxassis seansini hali boshlamagan edim.",
          ru: "Я ещё не запускал сеанс специалиста.",
        }[language]
      : "",
    {
      uz: "Qayta urinishim uchun asl topshiriqqa javob yozib, nimani o‘zgartirish kerakligini ayting.",
      ru: "Напишите в ответе на исходное поручение, что изменить, чтобы я попробовал ещё раз.",
    }[language],
  ]
    .filter(Boolean)
    .join(" ");
}
