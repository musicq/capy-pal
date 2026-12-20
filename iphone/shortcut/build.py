"""Generate Capy-Sync.shortcut with Apple's built-in actions. Sign only the account-free template."""

import argparse
import plistlib
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

actions = []


def packed(kind, value):
    return {"WFSerializationType": kind, "Value": value}


def token(value):
    return packed("WFTextTokenAttachment", value)


def var(name):
    return token({"Type": "Variable", "VariableName": name})


def text(*parts):
    value, attachments = "", {}
    for part in parts:
        if isinstance(part, dict):
            offset = len(value.encode("utf-16-le")) // 2
            attachments[f"{{{offset}, 1}}"] = part["Value"]
            value += "\ufffc"
        else:
            value += str(part)
    return packed(
        "WFTextTokenString", {"string": value, "attachmentsByRange": attachments}
    )


def action(name, **params):
    ident = str(uuid5(NAMESPACE_URL, f"capy-sync-v1/{len(actions)}/{name}")).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions." + name,
            "WFWorkflowActionParameters": {**params, "UUID": ident},
        }
    )
    return token({"Type": "ActionOutput", "OutputUUID": ident})


def fields(entries, number_keys=()):
    rows = [
        {
            "WFItemType": 3 if k in number_keys else 0,
            "WFKey": text(k),
            "WFValue": text(v),
        }
        for k, v in entries.items()
    ]
    return packed("WFDictionaryFieldValue", {"WFDictionaryFieldValueItems": rows})


def row(**entries):
    d = action("dictionary", WFItems=fields(entries, ("allDay", "value")))
    return action("gettext", WFTextActionText=text(d))


def setvar(name, value):
    action("setvariable", WFVariableName=name, WFInput=value)
    return var(name)


def get(key):
    return action("getvalueforkey", WFInput=config, WFDictionaryKey=key)


def fmt(value, pattern="yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX"):
    return action(
        "format.date",
        WFDate=text(value),
        WFDateFormatStyle="Custom",
        WFTimeFormatStyle="None",
        WFDateFormat=pattern,
    )


def adjust(value, operation, days=0):
    return action(
        "adjustdate",
        WFDate=text(value),
        WFAdjustOperation=operation,
        WFDuration=packed(
            "WFQuantityFieldValue", {"Unit": "days", "Magnitude": str(days)}
        ),
    )


def begin(kind, **params):
    group = str(uuid5(NAMESPACE_URL, f"capy-sync/group/{len(actions)}")).upper()
    action(kind, WFControlFlowMode=0, GroupingIdentifier=group, **params)
    return kind, group


def boundary(group, mode=2):
    return action(group[0], WFControlFlowMode=mode, GroupingIdentifier=group[1])


def when(left, operator, **params):
    kind = "WFNumberContentItem" if "WFNumberValue" in params else "WFStringContentItem"
    left = token(
        {
            **left["Value"],
            "Aggrandizements": [
                {"Type": "WFCoercionVariableAggrandizement", "CoercionItemClass": kind}
            ],
        }
    )
    return begin(
        "conditional",
        WFConditions=packed(
            "WFContentPredicateTableTemplate",
            {
                "WFActionParameterFilterPrefix": 1,
                "WFActionParameterFilterTemplates": [
                    {
                        "WFInput": {"Type": "Variable", "Variable": left},
                        "WFCondition": operator,
                        **params,
                    }
                ],
            },
        ),
    )


def each(items):
    return begin("repeat.each", WFInput=items)


def join(group):
    return action(
        "text.combine",
        text=boundary(group),
        WFTextSeparator="Custom",
        WFTextCustomSeparator=",",
    )


def detail(kind, item, key):
    return action("properties." + kind, WFInput=item, WFContentItemPropertyName=key)


def predicate(key, op, **values):
    return {"Property": key, "Operator": op, "Values": values, "Removable": True}


def find(kind, rules, **params):
    action(
        "nothing"
    )  # A Find action with implicit input would filter the preceding action instead of the phone.
    return action(
        "filter." + kind,
        WFContentItemFilter=packed(
            "WFContentPredicateTableTemplate",
            {
                "WFActionParameterFilterPrefix": 1,
                "WFContentPredicateBoundedDate": False,
                "WFActionParameterFilterTemplates": rules,
            },
        ),
        **params,
    )


def requested(source, collect):
    enabled = when(get(source), 4, WFConditionalActionString="yes")
    collect()
    boundary(enabled, 1)
    action("gettext", WFTextActionText="")
    return boundary(enabled)


def calendar_rows():
    events = find(
        "calendarevents",
        [predicate("Start Date", 0, Date=until), predicate("End Date", 2, Date=today)],
        WFContentItemLimitEnabled=True,
        WFContentItemLimitNumber=201,
        WFContentItemSortProperty="Start Date",
        WFContentItemSortOrder="Oldest First",
    )
    loop = each(events)
    item = var("Repeat Item")
    title = detail("calendarevents", item, "Title")
    calendar = detail("calendarevents", item, "Calendar")
    start = fmt(detail("calendarevents", item, "Start Date"))
    end = fmt(detail("calendarevents", item, "End Date"))
    flag = detail("calendarevents", item, "Is All Day")
    # A Boolean passed to Number is 1 or 0.
    all_day = action("math", WFInput=flag, WFMathOperation="+", WFMathOperand="0")
    row(title=title, calendar=calendar, start=start, end=end, allDay=all_day)
    return join(loop)


def reminder_rows():
    reminders = find(
        "reminders",
        [predicate("Is Completed", 4, Bool=False)],
        WFContentItemLimitEnabled=True,
        WFContentItemLimitNumber=201,
        WFContentItemSortProperty="Due Date",
        WFContentItemSortOrder="Oldest First",
    )
    loop = each(reminders)
    item = var("Repeat Item")
    title = detail("reminders", item, "Title")
    name = detail("reminders", item, "List")
    due = detail("reminders", item, "Due Date")
    dated = when(due, 100)
    fmt(due)
    boundary(dated, 1)
    action("gettext", WFTextActionText="")
    row(title=title, list=name, due=boundary(dated))
    return join(loop)


def health_type(kind):
    return {
        "Property": "Type",
        "Operator": 4,
        "Values": {"Enumeration": packed("WFStringSubstitutableState", kind)},
        "Removable": False,
        "Bounded": True,
    }


def recent_health_days(days):
    return {
        **predicate("Start Date", 1001, Unit=16, Number=str(days)),
        "Bounded": True,
        "Removable": False,
    }


def step_rows():
    samples = find(
        "health.quantity",
        [
            health_type("Steps"),
            recent_health_days(7),
        ],
        WFHKSampleFilteringGroupBy="Day",
        WFHKSampleFilteringFillMissing=False,
        WFHKSampleFilteringUnit="count",
    )
    loop = each(samples)
    item = var("Repeat Item")
    day = fmt(detail("health.quantity", item, "Start Date"), "yyyy-MM-dd")
    value = detail("health.quantity", item, "Value")
    number = action("detect.number", WFInput=value)
    row(day=day, value=action("round", WFInput=number, WFRoundTo="Ones"))
    return join(loop)


def epoch(date):
    # Both dates are after the fixed epoch, independent of Shortcuts' formatting language.
    return action(
        "gettimebetweendates",
        WFTimeUntilFromDate=text(origin),
        WFInput=text(date),
        WFTimeUntilUnit="Seconds",
    )


def math(left, op, right):
    return action(
        "math",
        WFInput=left,
        WFMathOperation=op,
        WFMathOperand=text(right) if isinstance(right, dict) else right,
    )


def numeric_bound(left, right, op):
    cond = when(left, op, WFNumberValue=text(right))
    action("getvariable", WFVariable=left)
    boundary(cond, 1)
    action("getvariable", WFVariable=right)
    return boundary(cond)


def sleep_rows():
    # Merge overlapping asleep stages from multiple sources locally, and clip them to each local day.
    samples = find(
        "health.quantity",
        [
            health_type("Sleep"),
            recent_health_days(8),
        ],
        WFHKSampleFilteringGroupBy="None",
        WFContentItemSortProperty="Start Date",
        WFContentItemSortOrder="Oldest First",
    )
    day = setvar("CapySleepDay", week)
    days = begin("repeat.count", WFRepeatCount=7)
    following = adjust(day, "Add", 1)
    begin_sec = epoch(day)
    end_sec = numeric_bound(epoch(following), epoch(now), 0)
    last = setvar("CapySleepEnd", begin_sec)
    total = setvar("CapySleepSeconds", action("number", WFNumberActionNumber="0"))
    loop = each(samples)
    # Shortcuts numbers repeat variables by nesting depth, including outer Repeat Count.
    item = var("Repeat Item 2")
    stage = detail("health.quantity", item, "Value")
    # Sleep stages as Health names them on an English or a Chinese (Simplified or Traditional) iPhone.
    matched = action(
        "text.match",
        text=text(stage),
        WFMatchTextPattern="(?i)^(?:asleep(?:.*)|core(?: sleep)?|deep(?: sleep)?|REM(?: sleep)?|睡着.*|睡著.*|已入睡.*|入睡.*|熟睡.*|核心睡眠|深度睡眠|快速[动動]眼(?:期)?(?:睡眠)?|浅睡.*|淺睡.*|深睡.*)$",
    )
    asleep = when(matched, 100)
    left = numeric_bound(epoch(detail("health.quantity", item, "Start Date")), last, 2)
    right = numeric_bound(
        epoch(detail("health.quantity", item, "End Date")), end_sec, 0
    )
    interval = when(right, 2, WFNumberValue=text(left))
    setvar("CapySleepSeconds", math(total, "+", math(right, "-", left)))
    setvar("CapySleepEnd", right)
    boundary(interval)
    boundary(asleep)
    boundary(loop)
    label = fmt(day, "yyyy-MM-dd")
    setvar("CapySleepDay", following)
    present = when(total, 2, WFNumberValue="0")
    minutes = action("round", WFInput=math(total, "÷", "60"), WFRoundTo="Ones")
    row(day=label, value=minutes)
    boundary(present, 1)
    action("nothing")
    boundary(present)
    return join(days)


def upload(payload):
    url, secret = get("url"), get("token")
    headers = fields({"Authorization": ""})
    headers["Value"]["WFDictionaryFieldValueItems"][0]["WFValue"] = text("Bearer ", secret)
    result = action(
        "downloadurl",
        WFURL=text(url),
        WFHTTPMethod="POST",
        WFHTTPBodyType="JSON",
        WFJSONValues=fields(payload),
        WFHTTPHeaders=headers,
    )
    failure = action("getvalueforkey", WFInput=result, WFDictionaryKey="error")
    failed = when(failure, 100)
    # "Capy sync failed". src/connect/phone-notifications.ts matches this title; change both, then rebuild and re-sign.
    action(
        "notification",
        WFNotificationActionTitle="Capy 同步失败",
        WFNotificationActionBody=text(failure),
    )
    boundary(failed)
    return result


def notification_property(*names):
    return token({
        "Type": "TriggerOutput",
        "TriggerIdentifier": "WFNotificationTrigger",
        "Aggrandizements": [
            {"Type": "WFPropertyVariableAggrandizement", "PropertyName": name}
            for name in names
        ],
    })


with_notifications = "--notifications" in sys.argv
if with_notifications:
    # Shown in the Shortcut: "Choose the notification apps. (1) Tap App after `from` in When I receive a notification
    # above; tap + to add another. (2) Tap the > on the same row and turn on Automation. Below is your personal setup:
    # don't screenshot or share it." The text in the Shortcut is still Chinese; changing it means re-signing both files.
    action("comment", WFCommentActionText=(
        "选择通知 App\n"
        "① 在上方 When I receive a notification 的 from 后点 App，点 ＋ 可再加一个。\n"
        "② 点同一行的 ›，打开 Automation 开关。\n"
        "下方是你的个人配置，请勿截图或分享。"
    ))
setup_index = len(actions)
setup = action("gettext", WFTextActionText="")
config = action("detect.dictionary", WFInput=setup)
if with_notifications:
    # Test an optional trigger property before formatting dates. A manual/time run has no notification.
    delivered = action("gettext", WFTextActionText=text(notification_property("Date")))
    incoming = when(delivered, 100)
    enabled = when(get("notifications"), 4, WFConditionalActionString="yes")
    sent = upload({
        "kind": "notification",
        "app": notification_property("App", "Bundle Identifier"),
        "title": notification_property("Title"),
        "body": notification_property("Body"),
        "date": fmt(notification_property("Date")),
        "timeSensitive": action("math", WFInput=notification_property("Is Time Sensitive"),
                                WFMathOperation="+", WFMathOperand="0"),
    })
    # On a real phone a run by hand also lands here: the missing trigger's Date still reads as a value. The server
    # can tell (nothing to read in it) and says so; only a run it took for a notification stops here, any other
    # goes on to the full sync below.
    empty = action("getvalueforkey", WFInput=sent, WFDictionaryKey="empty")
    real = when(empty, 101)
    action("exit")
    boundary(real)
    boundary(enabled)
    boundary(incoming)
    checkin = when(get("checkinOnly"), 4, WFConditionalActionString="yes")
    upload({"kind": "checkin"})
    action("exit")
    boundary(checkin)
now = action("date", WFDateActionMode="Current Date")
today = adjust(now, "Get Start of Day")
week = adjust(today, "Subtract", 6)
until = adjust(today, "Add", 14)
origin = action(
    "date", WFDateActionMode="Specified Date", WFDateActionDate="2001-01-01T00:00:00Z"
)
payload = {
    "capturedAt": fmt(now),
    "timezone": fmt(now, "VV"),
    "from": fmt(today),
    "until": fmt(until),
}
for name, collect in [
    ("calendar", calendar_rows),
    ("reminders", reminder_rows),
    ("steps", step_rows),
    ("sleep", sleep_rows),
]:
    payload[name] = requested(name, collect)
upload(payload)
# Scheduled runs have no caller that needs an output or an additional sharing prompt.
action("nothing")
workflow = {
    "WFWorkflowName": "Capy-Sync",
    "WFWorkflowClientVersion": "4040",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowTypes": [],
    "WFWorkflowIcon": {
        "WFWorkflowIconStartColor": 4282601983,
        "WFWorkflowIconGlyphNumber": 59845,
    },
    "WFWorkflowInputContentItemClasses": [],
    "WFWorkflowActions": actions,
    "WFWorkflowImportQuestions": [
        {
            "ActionIndex": setup_index,
            "Category": "Parameter",
            "ParameterKey": "WFTextActionText",
            "DefaultValue": "",
            # "Paste the personal setup you copied from your own Capy pairing page. Don't share a configured shortcut."
            "Text": "粘贴在你自己的 Capy 配对页复制的个人配置。请勿分享配置过的指令。",
        }
    ],
}
if with_notifications:
    # Share the notification trigger without selecting any of the owner's apps.
    workflow.update({
        "WFWorkflowClientVersion": "5111.0.2",
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowTriggers": [{
            "WFTriggerIdentifier": "WFNotificationTrigger",
            "WFTriggerUUID": str(uuid5(NAMESPACE_URL, "capy-sync/receive-notification")).upper(),
            # The owner chooses the source apps on their own phone.
            "WFTriggerSerializedParameters": {"Conditions": packed("WFContentPredicateTableTemplate", {
                "WFActionParameterFilterPrefix": 1, "WFContentPredicateBoundedDate": False,
                "WFActionParameterFilterTemplates": [],
            })},
        }],
    })

def validate_signed(signed, tmp):
    reader = tmp / "unpack"
    decoded = tmp / "decoded.plist"
    subprocess.run([
        "xcrun", "clang", "-fobjc-arc", "-framework", "Foundation",
        str(Path(__file__).with_name("unpack.m")), "-o", str(reader),
    ], check=True)
    subprocess.run([str(reader), str(signed), str(decoded)], check=True)
    actual = plistlib.loads(decoded.read_bytes())
    # Apple's exporter may write default fields and its own version. All functional
    # fields, including unknown additions, must match the workflow we generated.
    defaults = {
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": False,
        "WFQuickActionSurfaces": [],
        "WFWorkflowName": "Capy-Sync",
    }
    expected = {**defaults, **workflow}
    received = {**defaults, **actual}
    for key in sorted(expected.keys() | received.keys()):
        if key != "WFWorkflowClientVersion" and (
            key not in expected or key not in received or expected[key] != received[key]
        ):
            raise SystemExit(f"Signed template changed {key}. Keeping the existing release. "
                             "Signing notification templates requires a signer that supports iOS 27 triggers.")



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notifications", action="store_true", help="Build the version with an iOS 27 notification trigger.")
    parser.add_argument("--shortcuty", action="store_true", help="Use Shortcuty's signing service for the generated, account-free template.")
    parser.add_argument("--verify", type=Path, metavar="SIGNED_FILE", help="Check an existing signed download without replacing it.")
    args = parser.parse_args()
    destination = Path(__file__).resolve().parents[2] / "src/connect/Capy-Sync.shortcut"
    if with_notifications:
        destination = destination.with_name("Capy-Notifications.shortcut")
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        if args.verify:
            validate_signed(args.verify.resolve(), tmp)
        else:
            unsigned = tmp / "Capy-Sync.shortcut"
            signed = tmp / "signed.shortcut"
            unsigned.write_bytes(plistlib.dumps(workflow, fmt=plistlib.FMT_BINARY))
            if args.shortcuty:
                # This file is always generated above, with an empty setup answer, never taken from a phone.
                subprocess.run([
                    "curl", "--fail", "--silent", "--show-error", "--max-time", "90",
                    "--form", f"file=@{unsigned}", "--output", str(signed),
                    "https://sign.shortcuty.app/api/v1/sign",
                ], check=True)
            else:
                subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input",
                                str(unsigned), "--output", str(signed)], check=True)
            validate_signed(signed, tmp)
            # Stage the validated bytes on the same filesystem and publish in one rename.
            with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stage:
                stage.write(signed.read_bytes())
            staged = Path(stage.name)
            try:
                staged.chmod(0o644)
                staged.replace(destination)
            finally:
                staged.unlink(missing_ok=True)
