// 楼规：不收色情、赌博、毒品，以及成人用品/电子雾化推广。
// 只拦“推广/招揽”语境；单纯讨论这些议题（例如“赌博的危害”）不拦。
// 返回 { blocked, category }，不回显命中的文本。

const normalize = (value) =>
  String(value ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

// 明确指向推广/招揽的词，命中即拦。
const HARD_RULES = [
  {
    category: '色情',
    patterns: [
      /色情/,
      /情色/,
      /黄片/,
      /黄色网站/,
      /成人视频/,
      /成人电影/,
      /成人网站/,
      /成人直播/,
      /裸聊/,
      /裸舞/,
      /约炮/,
      /一夜情/,
      /性服务/,
      /性交易/,
      /卖淫/,
      /嫖娼/,
      /楼凤/,
      /外围女/,
      /援交/,
      /伴游/,
      /\bporn\b/i,
      /\bnsfw\b/i,
      /\bonlyfans\b/i,
      /\bescort\b/i,
      /\bsex\s+(?:service|video|chat|work)\b/i,
      /\bnude\b/i,
      /\bnaked\b/i,
      /\bxxx\b/i
    ]
  },
  {
    category: '赌博',
    patterns: [
      /赌场/,
      /赌局/,
      /赌资/,
      /赌球/,
      /赌钱/,
      /赌厅/,
      /网赌/,
      /线上赌/,
      /真人赌/,
      /下注/,
      /押注/,
      /投注/,
      /对赌/,
      /博彩/,
      /六合彩/,
      /时时彩/,
      /老虎机/,
      /娱乐城/,
      /赌城/,
      /返水/,
      /赔率/,
      /幸运抽选/,
      /(?:抽选|抽奖|开奖|抽签).{0,24}(?:bnb|eth|usdt|usdc|sol|钱包|付费|门票|入场费|押金)/i,
      /(?:bnb|eth|usdt|usdc|sol).{0,24}(?:抽选|抽奖|开奖|抽签)/i,
      /(?:付费|支付|押金).{0,16}(?:抽选|抽奖|开奖)/,
      /每钱包.{0,12}(?:一席|席位|抽选)/,
      /\b(?:lottery|raffle|sweepstakes)\b.{0,48}\b(?:bnb|eth|usdt|usdc|sol|wallet|entry|ticket|fee)\b/i,
      /\bcasino\b/i,
      /\bbetting\b/i,
      /\bsportsbook\b/i,
      /\bwager\b/i,
      /\bjackpot\b/i,
      /\broulette\b/i,
      /\bblackjack\b/i,
      /\bbaccarat\b/i
    ]
  },
  {
    category: '毒品',
    patterns: [
      /吸毒/,
      /贩毒/,
      /冰毒/,
      /海洛因/,
      /可卡因/,
      /摇头丸/,
      /麻古/,
      /氯胺酮/,
      /k粉/,
      /迷奸药/,
      /乖乖水/,
      /药物交易/,
      /\bmeth\b/i,
      /\bcocaine\b/i,
      /\bheroin\b/i,
      /\bfentanyl\b/i,
      /\becstasy\b/i,
      /\bketamine\b/i,
      /\bcannabis\b/i,
      /\bmarijuana\b/i
    ]
  },
  {
    category: '成人用品',
    patterns: [
      /成人用品/,
      /情趣用品/,
      /成人电子雾化/,
      /成人玩具/,
      /壮阳/,
      /催情/,
      /迷药/,
      /电子烟.{0,12}(?:购买|出售|代购|批发|代理|商城|目录|微商)/,
      /\bvape\b/i,
      /\bsex\s*toy\b/i,
      /\badult\s+(?:toy|product|video|content|site|service)\b/i,
      /\bviagra\b/i
    ]
  }
];

// 这些词本身可以出现在讨论里；只有和“招揽/交易”语境一起出现才拦。
const SOFT_RULES = [
  {
    category: '色情',
    terms: [/色情/, /成人内容/],
    promo:
      /(?:平台|网址|网站|群|联系|购买|出售|代购|代理|开户|充值|下载|访问|入口|链接|加我|私聊|telegram|微信|qq)/i
  },
  {
    category: '赌博',
    terms: [/赌博/, /奖池/, /\bbet\b/i],
    promo:
      /(?:平台|网址|网站|群|联系|购买|出售|代购|代理|开户|充值|下注|投注|押注|下载|访问|入口|链接|加我|私聊|telegram|微信|qq)/i
  },
  {
    category: '毒品',
    terms: [/毒品/, /大麻(?!花)/, /药物/],
    promo:
      /(?:平台|网址|网站|群|联系|购买|出售|交易|代购|代理|吸食|种植|下载|访问|入口|链接|加我|私聊|telegram|微信|qq)/i
  }
];

export function checkProhibited(...texts) {
  const text = normalize(texts.filter(Boolean).join('\n'));
  if (!text) return { blocked: false };
  // 空白/格式字符可以在词中间插入：再查一遍去掉所有空白后的紧凑形式。
  const compact = text.replace(/[\s\p{Cf}]/gu, '');
  const candidates = compact && compact !== text ? [text, compact] : [text];

  for (const rule of HARD_RULES) {
    if (
      candidates.some((candidate) =>
        rule.patterns.some((pattern) => pattern.test(candidate))
      )
    ) {
      return { blocked: true, category: rule.category };
    }
  }

  for (const rule of SOFT_RULES) {
    if (
      candidates.some(
        (candidate) =>
          rule.terms.some((pattern) => pattern.test(candidate)) &&
          rule.promo.test(candidate)
      )
    ) {
      return { blocked: true, category: rule.category };
    }
  }

  return { blocked: false };
}
