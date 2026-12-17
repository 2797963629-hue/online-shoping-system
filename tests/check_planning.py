"""只读检查购go的迭代范围与需求登记，不需要应用、数据库或第三方包。"""
from collections import Counter
from pathlib import Path
import re


DOCS = Path(__file__).resolve().parents[1] / "docs" / "development"
TICKET = r"GG-\d{3,}"
STATES = {"待评审", "已排期", "进行中", "待验收", "已验收", "已关闭", "阻塞", "暂缓"}


def check(backlog, plan):
    errors = []
    version = re.search(r"\*\*版本\*\*\s+`([^`\n]+)`", plan)
    phase = re.search(r"\*\*阶段\*\*\s+`([^`\n]+)`", plan)
    if not version or not phase:
        return ["任务书缺少版本或阶段，请保留模板中的加粗标签和反引号。"]
    version, phase = version[1], phase[1]
    if phase not in {"准备中", "执行中", "验收中", "已交付"}:
        errors.append(f"无法识别任务书阶段 {phase}")

    tickets = {}
    table = backlog.partition("## 登记表")[2].split("\n## ", 1)[0]
    for line in table.splitlines():
        if not line.startswith("|"):
            continue
        fields = [s.strip() for s in line.strip("|").split("|")]
        if fields[0] == "编号" or re.fullmatch(r"[-:]+", fields[0]):
            continue
        if len(fields) != 7 or not all(fields) or not re.fullmatch(TICKET, fields[0]):
            errors.append(f"登记表编号或字段有误，检查 {line[:45]}")
            continue
        key, priority, _, _, _, target, state = fields
        if key in tickets:
            errors.append(f"{key} 重复登记")
        if priority not in {"P0", "P1", "P2", "P3"} or state not in STATES:
            errors.append(f"{key} 的优先级或状态无效")
        tickets[key] = target
        if target == version:
            if phase == "准备中" and state != "已排期":
                errors.append(f"{key} 的状态 {state} 和准备阶段不符")
            if phase == "已交付" and state not in {"已验收", "已关闭"}:
                errors.append(f"{key} 尚未验收，请验收或记录结转并更新排期")

    # 只把本期任务下的三级标题计入范围，正文允许引用未来版本的事项。
    section = plan.partition("## 本期任务")[2].split("\n## ", 1)[0]
    headings = Counter(re.findall(r"^### (" + TICKET + r")\s+", section, re.MULTILINE))
    if not headings or not tickets:
        errors.append("未找到登记表或本期任务标题。")
    for key, count in headings.items():
        if count > 1:
            errors.append(f"{key} 在任务书重复出现")
        if tickets.get(key) != version:
            errors.append(f"{key} 未排入 {version}，清单记录为 {tickets.get(key, '未登记')}")
    for key, target in tickets.items():
        if target == version and key not in headings:
            errors.append(f"{key} 已排入 {version}，但任务书缺少对应标题")
    for key in sorted(set(re.findall(TICKET, backlog + plan)) - tickets.keys()):
        errors.append(f"正文引用了未登记的 {key}")
    return errors


if __name__ == "__main__":
    issues = check((DOCS / "需求与缺陷清单.md").read_text("utf-8"),
                   (DOCS / "当前迭代任务书.md").read_text("utf-8"))
    if issues:
        raise SystemExit("\n".join(issues))
    print("排期检查通过，需求编号、当前范围和阶段一致。")
