import { failureCode } from "./employee-failures";

// System notices are app-only operational facts, never attributed to the
// primary model. Do not interpolate titles, source text, provider output,
// commands or host paths into one of these durable messages.
type Copy = readonly [en: string, ru: string, uz: string];
const causes: readonly [RegExp, Copy][] = [
  [
    /^MODEL_RATE_LIMITED$/,
    [
      "The model is limiting requests.",
      "Модель временно ограничила число запросов.",
      "Model so‘rovlar sonini vaqtincha chekladi.",
    ],
  ],
  [
    /^(?:MODEL_(?:AUTH_FAILED|UNCONFIGURED)|CODEX_PROJECT_LOGIN_REQUIRED)$/,
    [
      "The model needs a working connection. Check its settings.",
      "Нет подключения к модели. Проверьте её настройки.",
      "Model bilan aloqa yo‘q. Uning sozlamalarini tekshiring.",
    ],
  ],
  [
    /^(?:MODEL_UNAVAILABLE|CODEX_.*_UNAVAILABLE)$/,
    [
      "The model is unavailable.",
      "Модель недоступна.",
      "Model hozir mavjud emas.",
    ],
  ],
  [
    /^(?:MODEL_REFUSED|MODEL_REQUEST_REJECTED|IMAGE_MODEL_REJECTED)$/,
    [
      "The model declined the request.",
      "Модель отклонила запрос.",
      "Model so‘rovni rad etdi.",
    ],
  ],
  [
    /^(?:MODEL_CONTEXT_TOO_LONG|CONTEXT_BUDGET_EXHAUSTED)$/,
    [
      "The request and its context are too long for this model.",
      "Запрос вместе с контекстом слишком велик для этой модели.",
      "So‘rov va unga oid ma’lumot bu model uchun juda uzun.",
    ],
  ],
  [
    /^(?:MODEL_|IMAGE_MODEL_|REPEATED_PLAN)/,
    [
      "The model did not return a usable result.",
      "Модель не вернула пригодный результат.",
      "Model foydalanish mumkin bo‘lgan natija qaytarmadi.",
    ],
  ],
  [
    /_BUDGET_EXHAUSTED$/,
    [
      "The limit for this work has been reached.",
      "Лимит для этой работы исчерпан.",
      "Bu ish uchun ajratilgan limit tugadi.",
    ],
  ],
  [
    /^(?:AUTHORITY_CHANGED|AUTHORIZATION_LOST|OWNER_LOST|CAPABILITY_NOT_DELEGATED|INPUT_PERMISSION_DENIED|IMAGE_EDITOR_ACCESS_CHANGED|MANDATE_CHANGED)$/,
    [
      "The step no longer has the access it needs.",
      "Для этого шага не хватает прав доступа.",
      "Bu qadam uchun zarur ruxsat yo‘q.",
    ],
  ],
  [
    /^(?:SESSION_STOP_UNCONFIRMED|SESSION_NEEDS_VERIFICATION|VERIFY_SESSION_CHECKPOINT|PLUGIN_NEEDS_VERIFICATION|PRIOR_EFFECT_REQUIRES_RECONCILIATION|CHECKPOINT_.*)$/,
    [
      "The outcome is uncertain. Check what happened before repeating the action.",
      "Результат не подтверждён. Проверьте его перед повторным запуском.",
      "Natija tasdiqlanmadi. Amalni takrorlashdan oldin nima bo‘lganini tekshiring.",
    ],
  ],
  [
    /^SESSION_RUN_(?:IDLE_TIMEOUT|TIME_LIMIT)$/,
    [
      "The Session timed out. Its result is unconfirmed.",
      "Время ожидания сессии истекло. Результат не подтверждён.",
      "Sessiyani kutish vaqti tugadi. Natija tasdiqlanmadi.",
    ],
  ],
  [
    /^(?:DELIVERY_UNVERIFIED|DELIVERABLE_NOT_PLANNED|SESSION_OUTPUT_MISSING)$/,
    [
      "Delivery of the requested result could not be verified.",
      "Не удалось подтвердить доставку запрошенного результата.",
      "So‘ralgan natija yetkazilgani tasdiqlanmadi.",
    ],
  ],
  [
    /^(?:SESSION_SELECTION_|SESSION_FOLLOW_UP_)/,
    [
      "The selected Session or its settings could not be used.",
      "Не удалось использовать выбранную сессию или её настройки.",
      "Tanlangan sessiya yoki uning sozlamalaridan foydalanib bo‘lmadi.",
    ],
  ],
  [
    /^(?:SOURCE_CHANGED|DEPENDENCY_CHANGED|GOAL_CHANGED|SESSION_ASSIGNMENT_CHANGED|TASK_TARGET_CHANGED|PLUGIN_CHANGED|IMAGE_EDITOR_PREVIEW_CHANGED)$/,
    [
      "The information for this step changed. Review the current version.",
      "Данные для этого шага изменились. Проверьте текущую версию.",
      "Bu qadam uchun ma’lumot o‘zgardi. Joriy versiyani tekshiring.",
    ],
  ],
  [
    /^(?:SOURCE_UNAVAILABLE|RESOURCE_NOT_FOUND|PREREQUISITE_MISSING|DEPENDENCY_UNAVAILABLE|INPUT_UNAVAILABLE|DIRECTORY_INVALID|MANAGED_DESTINATION_UNAVAILABLE|WORKSPACE_.*)$/,
    [
      "A required file, input or workspace is unavailable.",
      "Нужный файл, исходные данные или рабочая область недоступны.",
      "Zarur fayl, ma’lumot yoki ish maydoni mavjud emas.",
    ],
  ],
  [
    /^ATTACHMENT_STORAGE_FULL$/,
    [
      "There is no free space for the attachment.",
      "Для вложения не хватает места.",
      "Ilova uchun bo‘sh joy yetarli emas.",
    ],
  ],
  [
    /^(?:INVALID_DOCUMENT|ATTACHMENT_INPUT_REJECTED|PDF_UNAVAILABLE)$/,
    [
      "The file could not be processed.",
      "Не удалось обработать файл.",
      "Faylni qayta ishlab bo‘lmadi.",
    ],
  ],
  [
    /^(?:EMPLOYEE_EXECUTOR_UNAVAILABLE|MEDIA_WORKER_|MANAGED_RUNNER_|IMAGE_EDITOR_)/,
    [
      "The service running this step could not complete it.",
      "Сервису не удалось выполнить этот шаг.",
      "Xizmat bu qadamni bajara olmadi.",
    ],
  ],
  [
    /^(?:OWNER_BROWSER_LINK_REQUIRED|OWNER_DESIGN_LINK_REQUIRED)$/,
    [
      "Connect the required service in your settings.",
      "Подключите нужный сервис в настройках.",
      "Kerakli xizmatni sozlamalardan ulang.",
    ],
  ],
  [
    /^(?:PLUGIN_|BROWSER_)/,
    [
      "The tool did not return a verified result.",
      "Инструмент не вернул подтверждённый результат.",
      "Vosita tasdiqlangan natija qaytarmadi.",
    ],
  ],
  [
    /^TASK_/,
    [
      "The task or its board is unavailable.",
      "Задача или её доска недоступна.",
      "Vazifa yoki uning doskasi mavjud emas.",
    ],
  ],
  [
    /^SCHEDULE_/,
    [
      "The schedule needs your review.",
      "Проверьте расписание.",
      "Jadvalni tekshiring.",
    ],
  ],
  [
    /^(?:OWNER_DECLINED|AUTO_DENIED)$/,
    ["This step was declined.", "Этот шаг отклонён.", "Bu qadam rad etildi."],
  ],
];
const phases: Record<string, Copy> = {
  delayed: [
    "A retry is scheduled.",
    "Запланирована повторная попытка.",
    "Qayta urinish rejalashtirilgan.",
  ],
  blocked: [
    "This step is blocked.",
    "Этот шаг приостановлен.",
    "Bu qadam to‘xtatildi.",
  ],
  recovered: [
    "The earlier issue cleared and this step finished.",
    "Проблема устранена, этот шаг завершён.",
    "Avvalgi muammo bartaraf etildi va bu qadam yakunlandi.",
  ],
};

export function systemIssueStatus(
  reason: string,
  phase: string,
  language: string,
) {
  if (!failureCode(reason) || !Object.hasOwn(phases, phase)) return;
  const languageIndex = /^uz(?:-|$)/i.test(language)
    ? 2
    : /^ru(?:-|$)/i.test(language)
      ? 1
      : 0;
  const fact = phases[phase]![languageIndex];
  if (phase === "recovered") return fact;
  const cause = causes.find(([test]) => test.test(reason))?.[1][languageIndex];
  if (cause) return cause + " " + fact;
}

// Do not ask the dependency that failed to explain its own failure, or
// turn an authorization change into another provider request.
export function localIssueOnly(reason: string) {
  return /^(?:MODEL_|CODEX_|AUTHORITY_CHANGED|AUTHORIZATION_LOST|OWNER_LOST|CAPABILITY_NOT_DELEGATED|MANDATE_CHANGED|INPUT_PERMISSION_DENIED|IMAGE_EDITOR_ACCESS_CHANGED|SOURCE_CHANGED|SOURCE_UNAVAILABLE|.*_BUDGET_EXHAUSTED)/.test(
    reason,
  );
}
