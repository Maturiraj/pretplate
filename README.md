# Maturiraj · pretplate
 
Izvor je [Maturiraj/app na 0d2bb0d3be7b](https://github.com/Maturiraj/app/tree/0d2bb0d3be7b37f99e18130b8d4906dbda3b8e5f). Modul sadrži 22 izvornih datoteka. Putanje su očuvane radi rada u zajedničkoj Next.js aplikaciji. Povijest prije izdvajanja dostupna je u izvornom repozitoriju.

## Lokalni razvoj

Kloniraj ovaj repo i Maturiraj/app u susjedne mape. U zasebnom worktreeu aplikacije kreni od navedene izvorne verzije ili novije kompatibilne verzije. Za provjeru promjene napravi commit u modulu, a zatim iz korijena modula prenesi njegov diff u čisti integracijski worktree. U primjeru je putanja do tog worktreea ../app.

```sh
git diff --binary d25e0eabf70346cbe897c19a2ed9cb91bd7a660e HEAD -- . ':(exclude)README.md' > ../pretplate.patch
git -C ../app apply --check ../pretplate.patch
git -C ../app apply ../pretplate.patch
```

U aplikaciji pokreni ciljane testove, build i provjeru odgovarajuće rute. Za predaju otvori PR prema app s oznakom verzije modula. Sljedeći prijenos na granu koja već sadrži prethodno izdanje koristi SHA zadnjeg integriranog izdanja kao početak diffa. Hostanje, zajednička navigacija i Supabase migracije vode se u aplikaciji.
