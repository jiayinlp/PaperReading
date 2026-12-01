import { AppError, excerpt } from './util.js';

const text = { type: 'string' };
export const synthesisSchema = {
  type: 'object',
  properties: {
    overview: text,
    themes: { type: 'array', items: {
      type: 'object',
      properties: { title: text, discussion: text, references: { type: 'array', items: { type: 'integer' } } },
      required: ['title', 'discussion', 'references'],
      additionalProperties: false,
    } },
    gaps: text,
    relatedWork: text,
  },
  required: ['overview', 'themes', 'gaps', 'relatedWork'],
  additionalProperties: false,
};

function clip(value, limit) {
  return value?.length > limit ? excerpt(value, limit) + '［节选］' : value || undefined;
}

export function synthesisPrompt(papers, focus, language = 'zh-CN') {
  const perPaper = Math.min(5200, Math.floor(78_000 / papers.length));
  const materials = papers.map((paper, index) => {
    const hasSummary = !!paper.scientific_question && !!paper.approach;
    return {
      编号: index + 1,
      标题: paper.title,
      摘要: clip(paper.abstract, hasSummary ? Math.floor(perPaper * .4) : perPaper),
      已存总结: hasSummary ? {
        科学问题: clip(paper.scientific_question, Math.floor(perPaper * .23)),
        解决思路: clip(paper.approach, Math.floor(perPaper * .37)),
      } : undefined,
      PDF摘录: clip(paper.page_excerpt, perPaper),
    };
  });
  if (materials.every(paper => !paper.摘要 && !paper.已存总结 && !paper.PDF摘录)) {
    throw new AppError('这些论文没有可读的摘要或正文。请补充摘要后重新提交。', 422);
  }
  if (language === 'en') {
    return [
      'Selected papers and evidence. Bracketed citations refer to the reference numbers in the supplied evidence.\n' + JSON.stringify(materials),
      'Write an English related work synthesis. In overview, explain the common research questions and how the work developed. Group papers by method or problem in themes, compare the trade-offs and evidence in discussion, and list the paper numbers in references. In gaps, distinguish documented limitations from open questions. Write relatedWork as a standalone manuscript passage with [1]-style citations. Cover papers with sufficient evidence and identify missing evidence. Compare reported numbers only when benchmarks, budgets, and settings are comparable. Use the supplied evidence and return the requested JSON.' +
        (focus ? '\nUser’s focus for the synthesis:\n' + focus : ''),
    ];
  }
  return [
    '所选论文及其证据。方括号引用编号与资料中的编号对应。\n' + JSON.stringify(materials),
    '为这批论文写中文 Related Work 归纳。overview 说明共同科学问题与研究脉络。themes 按可解释的方法或问题分组，discussion 比较相近方法的关键取舍、实验证据与可比条件，references 列明涉及的论文编号。gaps 区分已知局限和待验证的问题。relatedWork 写成可单独阅读的论文段落，用 [1] 形式引用。尽量覆盖每篇资料充分的论文，并说明缺少证据的条目。遇到基准、预算或设置不同，避免直接把数字作为优劣结论。只用提供的资料，按要求返回 JSON。' +
      (focus ? '\n用户期望重点归纳：' + focus : ''),
  ];
}

export function parseSynthesis(source, paperCount) {
  const validText = value => typeof value === 'string' && !!value.trim();
  try {
    const { overview, themes, gaps, relatedWork } = JSON.parse(source.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''));
    if ([overview, gaps, relatedWork].every(validText) && Array.isArray(themes) && themes.length &&
      themes.every(theme => validText(theme?.title) && validText(theme?.discussion) && Array.isArray(theme.references) &&
        theme.references.length && theme.references.every(index => Number.isInteger(index) && index >= 1 && index <= paperCount))) {
      return { overview: overview.trim(), themes: themes.map(theme => ({
        title: theme.title.trim(), discussion: theme.discussion.trim(), references: [...new Set(theme.references)],
      })), gaps: gaps.trim(), relatedWork: relatedWork.trim() };
    }
  } catch {}
  throw new AppError('模型返回的归纳格式或引用编号有误。可以从看板重试。', 502);
}
