import {test,expect} from "@playwright/test";
import {PDFDocument} from "pdf-lib";
const a="33333333-3333-4333-8333-333333333333",b="44444444-4444-4444-8444-444444444444",missing="55555555-5555-4555-8555-555555555555";
async function setup(page:any,authenticated=true){
 const pdf=await PDFDocument.create();pdf.addPage([600,800]);const bytes=Buffer.from(await pdf.save());
 const documents=[a,b].map((id,i)=>({id,title:i?"Second document":"First document",status:"draft",signers:[],fields:[],original_path:id+".pdf",created_at:new Date().toISOString(),draft_revision:0}));
 if(authenticated)await page.addInitScript(()=>localStorage.setItem("sb-test-auth-token",JSON.stringify({access_token:"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fake",refresh_token:"test",expires_at:Math.floor(Date.now()/1000)+3600,token_type:"bearer",user:{id:"test",email:"readyreadymotors9999@gmail.com",aud:"authenticated"}})));
 await page.route("**/route-document.pdf",(route:any)=>route.fulfill({contentType:"application/pdf",body:bytes}));
 let reads=0;
 await page.route("https://test.supabase.co/**",(route:any)=>{
  if(route.request().url().includes("/rest/v1/documents"))return route.fulfill({json:documents});
  const body=route.request().postDataJSON();
  if(body.action==="recipients")return route.fulfill({json:{recipients:[]}});
  if(body.action==="detail"){
   reads++;const doc=documents.find(d=>d.id===body.documentId);
   return doc?route.fulfill({json:{document:doc,audit:[],url:"/route-document.pdf",capabilities:{documentSigners:true}}}):route.fulfill({status:404,json:{error:"Document not found."}});
  }
  return route.fulfill({status:400,json:{error:"Unexpected action"}});
 });
 return ()=>reads;
}
test("document URLs survive refresh and browser back/forward",async({page})=>{
 await setup(page);
 await page.goto("/");
 await page.getByRole("button",{name:/PDF First document/}).click();
 await expect(page).toHaveURL(new RegExp("#/documents/"+a+"$"));
 await expect(page.getByRole("heading",{name:"First document",exact:true})).toBeVisible();
 await page.reload();
 await expect(page.getByRole("heading",{name:"First document",exact:true})).toBeVisible();
 await page.getByRole("button",{name:"Back to documents"}).click();
 await expect(page).toHaveURL(/#\/$/);
 await page.getByRole("button",{name:/PDF Second document/}).click();
 await expect(page).toHaveURL(new RegExp("#/documents/"+b+"$"));
 await page.goBack();
 await expect(page.getByRole("button",{name:/PDF First document/})).toBeVisible();
 await page.goBack();
 await expect(page.getByRole("heading",{name:"First document",exact:true})).toBeVisible();
 await page.goForward();
 await expect(page.getByRole("button",{name:/PDF Second document/})).toBeVisible();
 await page.goForward();
 await expect(page.getByRole("heading",{name:"Second document",exact:true})).toBeVisible();
});
test("direct links load only the requested document and preserve owner errors",async({page})=>{
 await setup(page);
 await page.goto("/#/documents/"+b);
 await expect(page.getByRole("heading",{name:"Second document",exact:true})).toBeVisible();
 await page.goto("/#/documents/"+missing);
 await expect(page.getByText("Document not found.",{exact:true})).toBeVisible();
 await expect(page.getByLabel("Document toolbar",{exact:true})).toHaveCount(0);
});
test("document IDs do not bypass sign-in",async({page})=>{
 const reads=await setup(page,false);
 await page.goto("/#/documents/"+a);
 await expect(page.getByLabel("Password",{exact:true})).toBeVisible();
 expect(reads()).toBe(0);
});
