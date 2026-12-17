import {test,expect} from "@playwright/test";
import {PDFDocument} from "pdf-lib";

test("copying uses the emailed URL without renewal; reminders preserve it, and legacy links can be restored",async({page})=>{
 const pdf=await PDFDocument.create();pdf.addPage([600,800]);const bytes=Buffer.from(await pdf.save());
 const doc={id:"33333333-3333-4333-8333-333333333333",title:"Invitation test",status:"sent",fields:[],signers:[],original_path:"original.pdf",created_at:new Date().toISOString()};
 const expiry=new Date(Date.now()+3600000).toISOString();
 const invitations=[
  {id:"signed",signer_name:"Already Signed",recipient_email:"signed@example.com",status:"completed",expires_at:expiry,delivery:"email"},
  {id:"pending",signer_name:"Waiting Person",recipient_email:"waiting@example.com",status:"pending",expires_at:expiry,delivery:"email"},
  {id:"shared",signer_name:"Share Person",recipient_email:"share@example.com",status:"pending",expires_at:expiry,delivery:"share"},
  {id:"legacy",signer_name:"Legacy Person",recipient_email:"legacy@example.com",status:"pending",expires_at:expiry,delivery:"email"}
 ];
 const links:Record<string,string>={pending:"https://example.com/#/sign/"+ "a".repeat(64),shared:"https://example.com/#/sign/"+"b".repeat(64)};
 const originalLegacy="https://example.com/#/sign/"+"c".repeat(64);
 let reminders=0,copies=0,restores=0;
 await page.addInitScript(()=>{
  localStorage.setItem("sb-test-auth-token",JSON.stringify({access_token:"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fake",refresh_token:"test",expires_at:Math.floor(Date.now()/1000)+3600,token_type:"bearer",user:{id:"test",email:"readyreadymotors9999@gmail.com",aud:"authenticated"}}));
  Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async(value:string)=>{(window as any).copiedInvite=value;}}});
 });
 await page.route("**/invitation.pdf",route=>route.fulfill({contentType:"application/pdf",body:bytes}));
 await page.route("https://test.supabase.co/**",route=>{
  if(route.request().url().includes("/rest/v1/documents"))return route.fulfill({json:[doc]});
  const body=route.request().postDataJSON();
  if(body.action==="recipients")return route.fulfill({json:{recipients:[]}});
  if(body.action==="detail")return route.fulfill({json:{document:doc,audit:[],invitations,url:"/invitation.pdf",capabilities:{resendInvitation:true,copyInvitation:true}}});
  if(body.action==="download")return route.fulfill({json:{url:"/invitation.pdf"}});
  expect(body.sessionId).not.toBe("signed");
  const invitation=invitations.find(value=>value.id===body.sessionId)!;
  if(body.action==="copy_invitation"){
   copies++;
   return route.fulfill({json:links[body.sessionId]?{link:links[body.sessionId],expires_at:invitation.expires_at}:{needsOriginalLink:true}});
  }
  if(body.action==="restore_invitation_link"){
   if(body.link!==originalLegacy)return route.fulfill({status:409,json:{error:"That URL does not match this participant's current invitation. Nothing was changed."}});
   restores++;links.legacy=body.link;return route.fulfill({json:{link:body.link,expires_at:invitation.expires_at}});
  }
  if(body.action==="resend_invitation"){
   reminders++;invitation.expires_at=new Date(Date.now()+72*3600000).toISOString();
   return route.fulfill({json:{sent:true,link:links[body.sessionId],expires_at:invitation.expires_at}});
  }
  return route.fulfill({status:400,json:{error:"Unexpected action"}});
 });
 await page.goto("/");await page.getByRole("button",{name:/PDF Invitation test/}).click();
 const cards=page.locator(".invitation-card");
 const waiting=cards.filter({hasText:"Waiting Person"}),shared=cards.filter({hasText:"Share Person"}),legacy=cards.filter({hasText:"Legacy Person"});
 await expect(cards.filter({hasText:"Already Signed"}).getByRole("button")).toHaveCount(0);
 await waiting.getByRole("button",{name:"Copy invite URL",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).copiedInvite)).toBe(links.pending);
 expect(invitations[1].expires_at).toBe(expiry);expect(reminders).toBe(0);
 await waiting.getByRole("button",{name:"Copy invite URL",exact:true}).click();
 expect(copies).toBe(2);expect(invitations[1].expires_at).toBe(expiry);
 page.once("dialog",dialog=>dialog.dismiss());await waiting.getByRole("button",{name:"Resend invite",exact:true}).click();expect(reminders).toBe(0);
 page.once("dialog",dialog=>dialog.accept());await waiting.getByRole("button",{name:"Resend invite",exact:true}).click();
 await expect(page.getByText("Invitation resent",{exact:true})).toBeVisible();expect(reminders).toBe(1);
 await expect(page.getByLabel("Signing invite URL",{exact:true})).toHaveValue(links.pending);
 expect(new Date(invitations[1].expires_at).getTime()).toBeGreaterThan(Date.now()+71*3600000);
 await shared.getByRole("button",{name:"Copy invite URL",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).copiedInvite)).toBe(links.shared);expect(reminders).toBe(1);
 await legacy.getByRole("button",{name:"Copy invite URL",exact:true}).click();
 await page.getByLabel("Original URL from invitation email").fill(links.pending);
 await page.getByRole("button",{name:"Save original link"}).click();
 await expect(page.getByText(/That URL does not match/)).toBeVisible();expect(restores).toBe(0);
 await page.getByLabel("Original URL from invitation email").fill(originalLegacy);
 await page.getByRole("button",{name:"Save original link"}).click();
 await expect(page.getByLabel("Signing invite URL",{exact:true})).toHaveValue(originalLegacy);
 expect(restores).toBe(1);expect(invitations[3].expires_at).toBe(expiry);expect(reminders).toBe(1);
 await page.reload();await expect(page.getByLabel("Document toolbar",{exact:true})).toBeVisible();
 await waiting.getByRole("button",{name:"Copy invite URL",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).copiedInvite)).toBe(links.pending);
 doc.status="completed";doc.title="租车合同 - Yitong Ma";
 await page.goto("/");await page.getByRole("button",{name:/PDF 租车合同 - Yitong Ma/}).click();
 await expect(page.getByRole("button",{name:"Copy invite URL",exact:true})).toHaveCount(0);
 const downloadButton=page.getByLabel("Document toolbar",{exact:true}).getByRole("button",{name:/Download signed PDF/});
 await expect(downloadButton).toBeInViewport();
 const downloaded=page.waitForEvent("download");await downloadButton.click();
 expect((await downloaded).suggestedFilename()).toBe("租车合同 - Yitong Ma.pdf");
});
