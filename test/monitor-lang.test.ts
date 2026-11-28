import { test } from "node:test";
import { strict as assert } from "node:assert";
import { assessLanguage, stripNonProse, DEFAULT_LANGUAGE_CONFIG } from "../src/lib/monitor/lang.ts";

const englishProse =
  "The retry loop in the sync worker re-reads the queue on every tick. I traced the failure to a stale " +
  "offset: when the broker restarts, the consumer re-joins the group and the committed offset no longer " +
  "matches the partition generation. The fix is to reset the offset on generation mismatch and log the " +
  "recovery. I also added a test that simulates a broker restart between polls and asserts that no message " +
  "is skipped. The remaining risk is a double-delivery window during the reset, which the idempotency key " +
  "on the order record already covers.";

test("normal English prose is not an anomaly", () => {
  const a = assessLanguage(englishProse);
  assert.equal(a.anomaly, false);
  assert.equal(a.unexpected.length, 0);
});

test("substantial Chinese drift is an anomaly", () => {
  const drifted =
    "这个问题的根本原因是缓存失效逻辑有缺陷。当用户更新配置时，缓存没有正确地刷新，导致旧的数据仍然被使用。" +
    "我修复了这个问题，通过在配置更新时清除相关的缓存条目。同时添加了单元测试来验证这个行为。这个改动影响" +
    "了配置服务的主要逻辑，需要仔细审查。测试全部通过，现在可以继续下一步的工作了。让我检查一下还有没有其他" +
    "需要处理的问题。";
  const a = assessLanguage(drifted);
  assert.equal(a.anomaly, true);
  assert.ok(a.unexpected.includes("Han"));
});

test("English mixed with fenced source code is not an anomaly (code stripped)", () => {
  const mixed = `${englishProse}

Here is the change:

\`\`\`ts
// 注释：重置偏移量
const offset = computeOffset(generation);
log.info("重置完成", offset);
\`\`\`

The test simulates a broker restart and passes locally.`;
  const a = assessLanguage(mixed);
  assert.equal(a.anomaly, false);
});

test("inline code and URLs containing CJK do not trigger", () => {
  const text = `${englishProse}

See https://example.com/中文文档 for the upstream design note, and the identifier \`配置服务\` stays as-is
because the domain model uses these terms.`;
  const a = assessLanguage(text);
  assert.equal(a.anomaly, false);
});

test("legitimate multilingual output is not an anomaly when the script is expected", () => {
  const russian =
    "Проблема была в том, что обработчик очереди не учитывал повторные попытки. Я исправил логику повторных " +
    "попыток, добавив экспоненциальную задержку и ограничение на число попыток. Тесты проходят локально, " +
    "изменения затрагивают только модуль очереди. Следующий шаг — проверить поведение при недоступности брокера.";
  const a = assessLanguage(russian, { expectedLanguage: "ru" });
  assert.equal(a.anomaly, false);
  // Same text under an English expectation IS an anomaly.
  const b = assessLanguage(russian);
  assert.equal(b.anomaly, true);
});

test("short stray CJK does not trip (below floor)", () => {
  const a = assessLanguage(`${englishProse} The domain term 缓存失效 refers to cache invalidation.`);
  assert.equal(a.anomaly, false);
});

test("thresholds are configurable", () => {
  const drifted = "这个问题的根本原因是缓存失效逻辑有缺陷。当用户更新配置时，缓存没有正确地刷新。";
  const strict = assessLanguage(drifted, { ...DEFAULT_LANGUAGE_CONFIG, minProseChars: 20, nonLatinRatio: 0.1 });
  assert.equal(strict.anomaly, true);
  const lax = assessLanguage(drifted, { ...DEFAULT_LANGUAGE_CONFIG, minProseChars: 100_000 });
  assert.equal(lax.anomaly, false);
});

test("allowedScripts override the language mapping", () => {
  const korean = "이 문제는 큐 처리기가 재시도를 고려하지 않아서 발생했습니다. 지수 백오프를 추가하여 재시도 로직을 " +
    "수정했고, 단위 테스트도 모두 통과했습니다. 변경 사항은 큐 모듈에만 영향을 미치므로 다른 서비스에는 영향이 없습니다. " +
    "다음 단계는 브로커 장애 시 동작을 확인하는 것이며, 그 후 코드 리뷰를 요청할 예정입니다.";
  const a = assessLanguage(korean);
  assert.equal(a.anomaly, true);
  const b = assessLanguage(korean, { allowedScripts: ["Hangul", "Latin"] });
  assert.equal(b.anomaly, false);
});

test("stripNonProse removes fences, inline code, urls and paths", () => {
  const stripped = stripNonProse("look at `配置x` and https://x.example/路径 plus src/服务.ts:\n```py\n# 注释\n```\nbody");
  assert.ok(!stripped.includes("配置"));
  assert.ok(!stripped.includes("路径"));
  assert.ok(stripped.includes("body"));
});
