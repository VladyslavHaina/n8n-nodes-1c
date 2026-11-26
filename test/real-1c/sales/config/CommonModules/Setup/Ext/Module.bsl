Procedure Run() Export
	Content = New Array;
	For Each Kind In StrSplit("Catalogs,Documents,Constants,Enums,InformationRegisters,AccumulationRegisters", ",") Do
		For Each MetadataObject In Metadata[Kind] Do
			Content.Add(MetadataObject);
		EndDo;
	EndDo;
	SetStandardODataInterfaceContent(Content);
	AddUser("n8n", "FullRights");
	AddUser("reader", "Reader");
	AddUser("limited", "ProductsOnly");
EndProcedure

// No password: the Training version refuses to write a user that has one.
Procedure AddUser(Name, Role)
	User = InfoBaseUsers.CreateUser();
	User.Name = Name;
	User.StandardAuthentication = True;
	User.Roles.Add(Metadata.Roles[Role]);
	User.Write();
EndProcedure
