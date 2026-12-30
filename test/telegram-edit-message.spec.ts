import { InlineKeyboard } from "grammy";
import { agentReaction } from "../src/telegram/telegram-agent-scope";
import { TelegramService } from "../src/telegram/telegram.service";

const queues: Map<string, Promise<unknown>>[] = [];
function setup() {
  // Avoid constructing a bot or reading real credentials; all API calls are mocked.
  const service = Object.create(TelegramService.prototype) as TelegramService;
  const api = {
    editMessageText: jest.fn(),
    setMessageReaction: jest.fn(),
    answerCallbackQuery: jest.fn(),
    sendMessage: jest.fn(),
    sendDocument: jest.fn(),
    raw: { sendWidget: jest.fn(), answerWidgetQuery: jest.fn() },
  };
  const sends = new Map<string, Promise<unknown>>();
  queues.push(sends);
  Object.defineProperties(service, {
    bot: { value: { api } },
    sends: { value: sends },
  });
  return { service, api };
}
describe("Telegram panel transport", () => {
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await Promise.all(queues.flatMap((queue) => [...queue.values()]));
  });
  it("edits the original message with inline controls and no preview", async () => {
    const { service, api } = setup();
    const keyboard = new InlineKeyboard().text("Confirm", "confirm");
    await service.editMessage(42n, 10, "Draft", keyboard);
    expect(api.editMessageText).toHaveBeenCalledWith("42", 10, "Draft", {
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
  });
  it("sends agent text as a native reply with the exact review buttons", async () => {
    const { service, api } = setup();
    const keyboard = new InlineKeyboard().text(
      "Approve once",
      "ar:receipt:approve",
    );
    api.sendMessage.mockResolvedValue({ message_id: 24 });
    expect(
      await service.sendAgentPart(
        42n,
        { text: "Review", keyboard },
        async () => true,
        19,
      ),
    ).toBe(24);
    expect(api.sendMessage).toHaveBeenCalledWith("42", "Review", {
      reply_parameters: { message_id: 19, allow_sending_without_reply: true },
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
  });
  it.each<[string, string | undefined]>([
    ["👍", "👍"],
    ["👍🏽", "👍"],
    ["❤️", "❤"],
    ["❤️‍🔥", "❤‍🔥"],
    ["🤷🏽‍♀️", "🤷‍♀"],
    ["🇺🇿", undefined],
    ["👩🏽‍💻", undefined],
  ])(
    "uses Telegram's base reaction for %s when available",
    (input, expected) => {
      expect(agentReaction(input)).toBe(expected);
    },
  );
  it("reacts on the input itself only after the final access check", async () => {
    const { service, api } = setup();
    api.setMessageReaction.mockResolvedValue(true);
    expect(
      await service.setAgentReaction(42n, 19, "👍", async () => false),
    ).toBeFalsy();
    expect(api.setMessageReaction).not.toHaveBeenCalled();
    expect(
      await service.setAgentReaction(43n, 20, "👍", async () => true),
    ).toBe(true);
    expect(api.setMessageReaction).toHaveBeenCalledWith("43", 20, [
      { type: "emoji", emoji: "👍" },
    ]);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
  it.each([
    { error_code: 429, parameters: { retry_after: 1 } },
    new Error("Uncertain reaction result"),
  ])(
    "leaves reaction retries to the relay without a second send",
    async (error) => {
      const { service, api } = setup();
      api.setMessageReaction.mockRejectedValue(error);
      await expect(
        service.setAgentReaction(42n, 19, "❤", async () => true),
      ).rejects.toBe(error);
      expect(api.setMessageReaction).toHaveBeenCalledTimes(1);
      expect(api.sendMessage).not.toHaveBeenCalled();
    },
  );
  it("uploads the agent's verified bytes only after the final access check", async () => {
    const { service, api } = setup();
    const part = { name: "report.txt", bytes: Buffer.from("Hello") };
    api.sendDocument.mockResolvedValue({ message_id: 33 });
    expect(
      await service.sendAgentPart(42n, part, async () => false),
    ).toBeNull();
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(await service.sendAgentPart(43n, part, async () => true, 24)).toBe(
      33,
    );
    expect(api.sendDocument).toHaveBeenCalledWith(
      "43",
      expect.objectContaining({ filename: part.name }),
      {
        reply_parameters: { message_id: 24, allow_sending_without_reply: true },
      },
    );
    expect(await api.sendDocument.mock.calls[0]![1].toRaw()).toEqual(
      part.bytes,
    );
  });
  it("accepts only Telegram's known benign message-is-not-modified failure", async () => {
    const { service, api } = setup();
    api.editMessageText.mockRejectedValueOnce({
      error_code: 400,
      description:
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
    });
    await expect(
      service.editMessage(42n, 10, "Draft"),
    ).resolves.toBeUndefined();
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
  });
  it.each([
    { error_code: 400, description: "Bad Request: message to edit not found" },
    { error_code: 403, description: "Forbidden: bot was blocked" },
    new Error("uncertain network result"),
  ])(
    "propagates other edit failures without alternate sends or retries",
    async (error) => {
      const { service, api } = setup();
      api.editMessageText.mockRejectedValueOnce(error);
      await expect(service.editMessage(42n, 10, "Draft")).rejects.toBe(error);
      expect(api.editMessageText).toHaveBeenCalledTimes(1);
    },
  );
  it("uses callback acknowledgment text for stale panels", async () => {
    const { service, api } = setup();
    await service.answerCallback("callback", "These buttons are old");
    expect(api.answerCallbackQuery).toHaveBeenCalledWith("callback", {
      text: "These buttons are old",
    });
  });

  it("uses MarkdownV2 and preserves the reply reference if Telegram rejects formatting", async () => {
    const { service, api } = setup();
    const reply = { message_id: 100, allow_sending_without_reply: true };
    api.sendMessage.mockRejectedValueOnce({
      error_code: 400,
      description: "Bad Request: can't parse entities",
    });
    await service.sendMessage(42n, "Done.", undefined, {
      markdown: "*Done\\.*",
      replyTo: 100,
    });
    expect(api.sendMessage).toHaveBeenNthCalledWith(
      1,
      "42",
      "*Done\\.*",
      expect.objectContaining({
        parse_mode: "MarkdownV2",
        reply_parameters: reply,
      }),
    );
    expect(api.sendMessage).toHaveBeenNthCalledWith(
      2,
      "42",
      "Done.",
      expect.objectContaining({ reply_parameters: reply }),
    );
    expect(api.sendMessage.mock.calls[1]?.[2]).not.toHaveProperty("parse_mode");
  });

  it("sends private widget state through the raw Bot API only when enabled", async () => {
    const { service, api } = setup();
    const env = { ...process.env };
    delete env.TELEGRAM_WIDGETS_ENABLED;
    jest.replaceProperty(process, "env", env);
    await expect(
      service.sendWidget(42n, "<p>Tracker</p>", "Tracker"),
    ).resolves.toBeNull();
    expect(api.raw.sendWidget).not.toHaveBeenCalled();

    env.TELEGRAM_WIDGETS_ENABLED = "true";
    api.raw.sendWidget.mockResolvedValue({ message_id: 100 });
    await expect(
      service.sendWidget(
        42n,
        "<p>Tracker</p>",
        "Tracker",
        undefined,
        "session-1",
      ),
    ).resolves.toEqual({ message_id: 100 });
    expect(api.raw.sendWidget).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: "42",
        chat_data: "session-1",
        allow_queries: true,
      }),
      expect.anything(),
    );
    await service.answerWidgetQuery("123", '{"rows":[]}');
    expect(api.raw.answerWidgetQuery).toHaveBeenCalledWith(
      { widget_query_id: "123", data: '{"rows":[]}' },
      expect.anything(),
    );
  });
});
