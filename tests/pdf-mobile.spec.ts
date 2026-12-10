import {test,expect} from "@playwright/test";
import {PDFDocument,StandardFonts,rgb} from "pdf-lib";
import {readFile} from "node:fs/promises";
test.use({browserName:"webkit",viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true});
for(const retry of [false,true])test("mobile Safari renders an image-heavy multipage signing PDF"+(retry?" and retries a rejected canvas":""),async({page})=>{
 const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);
 const logo=await pdf.embedPng(await readFile("public/esign-icon.png"));
 for(let i=0;i<8;i++){
  const sheet=pdf.addPage([612,792]);
  sheet.drawImage(logo,{x:40,y:650,width:90,height:90});
  sheet.drawText("Vehicle investment agreement - page "+(i+1),{x:40,y:620,size:16,font,color:rgb(.1,.2,.3)});
  for(let n=0;n<20;n++)sheet.drawText("Agreement terms and signature verification information.",{x:40,y:580-n*20,size:11,font});
 }
 const bytes=Buffer.from(await pdf.save());let viewed=0,completed=false;
 if(retry)await page.addInitScript(()=>{
  const draw=CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage=function(...args:any[]){
   if(this.canvas.closest(".pdf-page")&&!(window as any).canvasAllocationRetried){
    (window as any).canvasAllocationRetried=true;
    throw new DOMException("Canvas unavailable","InvalidStateError");
   }
   return (draw as any).apply(this,args);
  } as any;
 });
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 await page.route("**/mobile-contract.pdf",route=>route.fulfill({contentType:"application/pdf",body:bytes}));
 await page.route("https://test.supabase.co/**",route=>{
  const body=route.request().postDataJSON();
  if(body.action==="session")return route.fulfill({json:{title:"投资合同 Mobile test",email:"signer@example.com",recipient_name:"Test Recipient",fields:[
   {id:"one",page:1,type:"signature",signer:"recipient",x:.2,y:.3,width:.25,height:.04},
   {id:"two",page:1,type:"date",signer:"recipient",x:.2,y:.4,width:.14,height:.028}
  ],expires_at:new Date(Date.now()+3600000).toISOString(),url:"/mobile-contract.pdf"}});
  if(body.action==="viewed"){viewed++;return route.fulfill({json:{ok:true}});}
  if(body.action==="complete"){completed=true;return route.fulfill({json:{completed:true}});}
  return route.fulfill({status:400,json:{error:"Unexpected action"}});
 });
 await page.goto("/#/sign/"+"a".repeat(64));
 await expect(page.getByRole("heading",{name:"投资合同 Mobile test"})).toBeVisible();
 await expect(page.locator(".pdf-page")).toHaveCount(8);
 await expect.poll(()=>viewed,{timeout:30000}).toBe(1);
 await expect(page.getByRole("alert")).toHaveCount(0);
 const total=await page.locator(".pdf-page canvas").evaluateAll(elements=>elements.reduce((sum,element)=>sum+(element as HTMLCanvasElement).width*(element as HTMLCanvasElement).height,0));
 expect(total).toBeGreaterThan(0);expect(total).toBeLessThan(12_100_000);
 if(retry)expect(await page.evaluate(()=>(window as any).canvasAllocationRetried)).toBe(true);
 expect(errors).toEqual([]);
 await page.getByRole("button",{name:"Open recipient signature field 1 on page 1",exact:true}).click();
 const dialog=page.getByRole("dialog");
 await dialog.getByLabel("Type your signature name").fill("Test Recipient");
 await dialog.getByRole("button",{name:"Add signature",exact:true}).click();
 await page.getByRole("button",{name:"Agree & sign document"}).click();
 await expect(page.getByRole("heading",{name:"You’re all signed."})).toBeVisible();
 expect(completed).toBe(true);
});
