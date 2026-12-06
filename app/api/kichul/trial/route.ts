import {NextRequest, NextResponse} from "next/server";
import {readActiveSession} from "../../../../lib/auth/activeSession";
import {authCookieNames} from "../../../../lib/auth/config";
import {isSameOriginRequest} from "../../../../lib/auth/sameOrigin";
import {readKichulTrial, startKichulTrial} from "../../../../lib/db/kichulTrials";
import {withRequestObservability} from "../../../../lib/observability/http";
export const runtime = "nodejs";
async function POSTHandler(request:NextRequest) {
  const headers={"Cache-Control":"no-store"};
  if(!isSameOriginRequest(request))return NextResponse.json({error:"허용되지 않은 요청입니다."},{status:403,headers});
  const session=await readActiveSession(request.cookies.get(authCookieNames.session)?.value);
  if(!session)return NextResponse.json({error:"로그인이 필요합니다."},{status:401,headers});
  return NextResponse.json({trial:await startKichulTrial(session.id)},{headers});
}
/** 화면이 남은 체험 시간을 다시 맞출 때 읽는다. */
async function GETHandler(request:NextRequest) {
  const headers={"Cache-Control":"no-store"};
  const session=await readActiveSession(request.cookies.get(authCookieNames.session)?.value);
  if(!session)return NextResponse.json({error:"로그인이 필요합니다."},{status:401,headers});
  return NextResponse.json({trial:await readKichulTrial(session.id)},{headers});
}
export const GET = withRequestObservability(GETHandler);
export const POST = withRequestObservability(POSTHandler);
