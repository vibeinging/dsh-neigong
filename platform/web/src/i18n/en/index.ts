import type zh from "../zh";
import type { Messages } from "../types";
import common from "./common";
import config from "./config";
import infra from "./infra";
import ops from "./ops";
import llm_admin from "./llm-admin";
import menus_admin from "./menus-admin";
import access from "./access";
import distribution from "./distribution";
import market from "./market";
import portal from "./portal";
import keys from "./keys";
import auth from "./auth";
import registry from "./registry";
import audit from "./audit";
import hub from "./hub";
import tokens from "./tokens";
import onboarding from "./onboarding";
import getStarted from "./get-started";
import build from "./build";
import sso from "./sso";
import requests from "./requests";
import studio from "./studio";
import appGuide from "./app-guide";
import ext from "./ext";
import { sharedCredentials } from "./shared-credentials";
import { organization } from "./organization";
import { assistant } from "./assistant";
import { im } from "./im";

/** 英文文案：按中文的结构写（Messages 类型保证缺键会编译报错），这里合并成一棵树。 */
export default {
  organization,
  assistant,
  im,
  ...common,
  sharedCredentials,
  ...config,
  ...infra,
  ...ops,
  ...llm_admin,
  ...menus_admin,
  ...access,
  ...distribution,
  ...market,
  ...portal,
  ...keys,
  ...auth,
  ...registry,
  ...audit,
  ...hub,
  ...tokens,
  ...onboarding,
  ...getStarted,
  ...build,
  ...sso,
  ...requests,
  ...studio,
  ...appGuide,
  ...ext,
} satisfies Messages<typeof zh>;
