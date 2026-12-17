-- Forms can also be delivered to a Terra Forms endpoint (Terra Desk), e.g. https://desk.example.com/f/<form id>.
alter table site_forms drop constraint site_forms_delivery_check;
alter table site_forms add constraint site_forms_delivery_check check (delivery in ('emailjs', 'terraforms', 'none'));
alter table site_forms add column endpoint_url text;
-- Terra Forms "Private website chat API" key (tf_...), encrypted like the other keys.
alter table site_forms add column api_key_enc text, add column api_key_last4 text;
